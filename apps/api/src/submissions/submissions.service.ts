import { problemJudgeMode, reserveWork, releaseWork, type WorkKind } from "@oj/shared";
import { workloadHttpError } from "../common/workload-error";
import {
  BadRequestException,
  ConflictException,
  Logger,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { Queue } from "bullmq";
import type Redis from "ioredis";
import { prisma, Prisma } from "@oj/db";
import {
  JUDGE_LOCAL_QUEUE_NAME,
  JUDGE_REMOTE_QUEUE_NAME,
  SUBMISSION_FEED_CHANNEL,
  isTerminalVerdict,
  submissionResultChannel,
  type CreateSubmissionDto,
  type JudgeResultDto,
  type SubmissionListQueryDto,
  type Verdict,
} from "@oj/shared";
import type { RequestUser } from "../common/decorators";
import { JUDGE_LOCAL_QUEUE, JUDGE_REMOTE_QUEUE, REDIS_CLIENT } from "../common/redis.providers";

import { BillingService, currentMonthKey } from "../billing/billing.service";
import { AchievementsService } from "../achievements/achievements.service";
import { evaluateInvitee } from "../referrals/referral-engine";

const PAGE_SIZE = 20;
const FEED_SIZE = 50;


@Injectable()
export class SubmissionsService {
  private readonly logger = new Logger(SubmissionsService.name);
  constructor(
    @Inject(JUDGE_LOCAL_QUEUE) private readonly localQueue: Queue,
    @Inject(JUDGE_REMOTE_QUEUE) private readonly remoteQueue: Queue,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly billing: BillingService,
    private readonly achievements: AchievementsService,
  ) {}

  async create(userId: string, dto: CreateSubmissionDto): Promise<{ id: string }> {
    let reserved: { id: string; kind: WorkKind } | undefined;
    try {
      const submission = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
        if (dto.clientRequestId) {
          const previous = await tx.submission.findUnique({ where: { userId_clientRequestId: { userId, clientRequestId: dto.clientRequestId } } });
          if (previous) {
            if (previous.sourceCode !== dto.sourceCode || previous.languageKey !== dto.languageKey || previous.problemId !== dto.problemId ||
              previous.contestParticipantId !== (dto.contestParticipantId ?? null)) throw new ConflictException("This request key was used for another submission");
            return previous;
          }
        }
        const actor = await tx.user.findUnique({ where: { id: userId } });
        const problem = await tx.problem.findUnique({ where: { id: dto.problemId }, include: { _count: { select: { testCases: true } } } });
        if (!actor || !problem || (!problem.visibility && actor.role !== "ADMIN")) throw new NotFoundException("Problem not found");
        if (problemJudgeMode(problem) === "UNAVAILABLE") throw new BadRequestException("This problem is not currently gradeable");
        let participantId: string | undefined;
        const receivedAt = new Date();
        if (dto.contestId) {
          if (!dto.contestParticipantId) throw new BadRequestException("Reload this exam to identify the current attempt");
          const participant = await tx.contestParticipant.findUnique({ where: { id: dto.contestParticipantId }, include: { contest: true } });
          if (!participant || participant.userId !== userId || participant.contestId !== dto.contestId || participant.status === "FINISHED" ||
            receivedAt >= participant.endsAt || receivedAt < participant.startedAt || (!participant.contest.isPublic && actor.role !== "ADMIN")) {
            throw new ForbiddenException("This contest window is closed or you have not started it yet.");
          }
          if (!(await tx.contestProblem.findUnique({ where: { contestId_problemId: { contestId: dto.contestId, problemId: dto.problemId } } }))) {
            throw new ForbiddenException("This problem does not belong to the exam");
          }
          participantId = participant.id;
        }
        if (await tx.submission.count({ where: { userId, verdict: { in: ["PENDING", "JUDGING"] } } }) >= 3) {
          throw new HttpException("You already have three unfinished submissions. Wait for one to finish.", HttpStatus.TOO_MANY_REQUESTS);
        }
        await this.billing.assertCanSubmit(userId, tx);
        const row = await tx.submission.create({ data: {
          userId, problemId: dto.problemId, contestId: dto.contestId, contestParticipantId: participantId,
          clientRequestId: dto.clientRequestId, languageKey: dto.languageKey, sourceCode: dto.sourceCode,
          status: "PENDING", verdict: "PENDING", createdAt: receivedAt, quotaMonth: currentMonthKey(receivedAt),
          judgedOn: problem._count.testCases ? "SELF" : "REMOTE",
        } });
        const kind = row.judgedOn === "SELF" ? "submit" : "remote";
        await reserveWork(this.redis, kind, userId, row.id);
        reserved = { id: row.id, kind };
        return row;
      });
      // The committed submission is the outbox. A queue outage is recovered by the dispatcher.
      void this.dispatchOne(submission.id).catch(() => this.logger.warn(`Submission ${submission.id} awaiting queue recovery`));
      if (!submission.contestId) this.publishFeed();
      return { id: submission.id };
    } catch (error) {
      if (reserved) await releaseWork(this.redis, reserved.kind, userId, reserved.id, true).catch(() => {});
      workloadHttpError(error);
    }
  }

  async dispatchOne(id: string) {
    const row = await prisma.submission.findUnique({ where: { id } });
    if (!row || row.queuedAt || row.verdict !== "PENDING") return;
    const local = row.judgedOn === "SELF";
    await (local ? this.localQueue : this.remoteQueue).add(local ? JUDGE_LOCAL_QUEUE_NAME : JUDGE_REMOTE_QUEUE_NAME,
      { submissionId: row.id, evaluationVersion: row.evaluationVersion }, { jobId: `${row.id}-${row.evaluationVersion}`, attempts: 3, backoff: { type: "exponential", delay: 2000 } });
    await prisma.submission.updateMany({ where: { id, evaluationVersion: row.evaluationVersion, queuedAt: null }, data: { queuedAt: new Date() } });
  }

  async detail(id: string, requester: RequestUser | null) {
    const submission = await this.findWithResults(id);
    if (!submission || !this.canSeeSource(submission.userId, requester)) throw new NotFoundException("Submission not found");
    return this.toPublicDetail(submission, this.canSeeSource(submission.userId, requester));
  }

  /** Always scoped to the caller's own submissions — `query.user` is accepted for shape
   * compatibility with the frontend's `?user=me` but its value is never actually consulted, since
   * there is no legitimate case for one account to list another's submission history (verdicts,
   * timings, and per-problem activity — including during a live contest — are not public data).
   * `requester` is guaranteed non-null by the controller no longer allowing anonymous access. */
  async list(query: SubmissionListQueryDto, requester: RequestUser) {
    const where: Record<string, unknown> = { userId: requester.id };

    if (query.problem) where.problemId = query.problem;
    if (query.contestId) where.contestId = query.contestId;

    const page = Math.max(1, parseInt(query.page ?? "1", 10) || 1);
    const pageSize = query.pageSize ? Math.min(200, Math.max(1, parseInt(query.pageSize, 10) || PAGE_SIZE)) : PAGE_SIZE;

    const [rows, total] = await Promise.all([
      prisma.submission.findMany({
        where,
        select: {
          id: true,
          problemId: true,
          languageKey: true,
          status: true,
          verdict: true,
          timeMs: true,
          memoryKb: true,
          createdAt: true,
          problem: { select: { slug: true, title: true, tags: { select: { tag: { select: { slug: true } } } } } },
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.submission.count({ where }),
    ]);

    return {
      items: rows.map((s) => ({
        id: s.id,
        problemId: s.problemId,
        problemSlug: s.problem.slug,
        problemTitle: s.problem.title,
        problemTags: s.problem.tags.map((t) => t.tag.slug),
        languageKey: s.languageKey,
        status: s.status,
        verdict: s.verdict,
        timeMs: s.timeMs,
        memoryKb: s.memoryKb,
        createdAt: s.createdAt,
      })),
      total,
      page,
    };
  }

  private feedLoading: Promise<Awaited<ReturnType<SubmissionsService["loadFeed"]>>> | null = null;
  private feedQueued: Promise<Awaited<ReturnType<SubmissionsService["loadFeed"]>>> | null = null;

  /** Shared by every open feed stream in this process, so one publish costs one query rather than
   * one per viewer. A caller arriving mid-read may have been woken by a write that read missed, so
   * it waits for the next fresh read instead of joining the in-flight one. */
  feed() {
    if (!this.feedLoading) {
      this.feedLoading = this.loadFeed().finally(() => { this.feedLoading = null; });
      return this.feedLoading;
    }
    this.feedQueued ??= this.feedLoading.catch(() => undefined).then(() => { this.feedQueued = null; return this.feed(); });
    return this.feedQueued;
  }

  /** Latest practice submissions from every user. Contest attempts are excluded (live exam
   * activity is not public), as are hidden problems and accounts pending deletion. Never carries
   * source code or compiler output. */
  private async loadFeed() {
    const rows = await prisma.submission.findMany({
      where: { contestId: null, contestParticipantId: null, problem: { visibility: true }, user: { deletionRequestedAt: null } },
      select: {
        id: true, languageKey: true, verdict: true, timeMs: true, createdAt: true,
        user: { select: { handle: true } },
        problem: { select: { slug: true, title: true } },
      },
      orderBy: { createdAt: "desc" },
      take: FEED_SIZE,
    });
    return rows.map((s) => ({
      id: s.id, handle: s.user.handle, problemSlug: s.problem.slug, problemTitle: s.problem.title,
      languageKey: s.languageKey, verdict: s.verdict, timeMs: s.timeMs, createdAt: s.createdAt,
    }));
  }

  private publishFeed() {
    void this.redis.publish(SUBMISSION_FEED_CHANNEL, "1").catch(() => this.logger.warn("Submission feed notification unavailable"));
  }

  /** Used by the internal judge-result callback. Returns the updated public detail (no
   * sourceCode) so the caller can publish it to the SSE channel. */
  // Only PENDING/JUDGING are valid states to update FROM — a submission already in a terminal
  // verdict has finished judging, full stop.
  private static readonly OPEN_VERDICTS: Verdict[] = ["PENDING", "JUDGING"];

  /**
   * Conditional on the submission still being in a non-terminal state (PENDING/JUDGING) — not a
   * plain unconditional update — so a stalled BullMQ job's retry, or any other duplicate/delayed
   * delivery of a result for the same submission, can't clobber an already-terminal verdict back
   * to an earlier state, and can't re-trigger AC achievement evaluation (duplicate notifications)
   * for a submission that was already AC. The interim "JUDGING" update from worker.ts and the
   * final terminal update both still apply normally through this same check, since PENDING and
   * JUDGING are both in OPEN_VERDICTS — only a THIRD, stale call arriving after the real terminal
   * result is what this actually blocks.
   */
  async applyJudgeResult(submissionId: string, dto: JudgeResultDto, onlyWithoutPendingResult = false) {
    const terminal = isTerminalVerdict(dto.status as Verdict);
    const data: Record<string, unknown> = { status: dto.status, verdict: dto.status };
    if (dto.timeMs !== undefined) data.timeMs = dto.timeMs;
    if (dto.memoryKb !== undefined) data.memoryKb = dto.memoryKb;
    if (dto.score !== undefined) data.score = dto.score;
    if (dto.compileError !== undefined) data.compileError = dto.compileError;
    if (dto.judgedOn !== undefined) data.judgedOn = dto.judgedOn;
    if (terminal) { data.judgedAt = new Date(); data.pendingJudgeResult = Prisma.DbNull; }

    const claimed = await prisma.$transaction(async (tx) => {
      const claimed = await tx.submission.updateMany({
        where: { id: submissionId, evaluationVersion: dto.evaluationVersion ?? 1, verdict: { in: SubmissionsService.OPEN_VERDICTS },
          ...(onlyWithoutPendingResult ? { pendingJudgeResult: { equals: Prisma.DbNull } } : {}) }, data,
      });
      if (claimed.count && dto.status === "SE") {
        const row = await tx.submission.findUniqueOrThrow({ where: { id: submissionId } });
        if (!row.quotaRefundedAt) {
          await this.billing.refundSubmitQuota(row.userId, row.quotaMonth ?? currentMonthKey(row.createdAt), tx);
          await tx.submission.update({ where: { id: submissionId }, data: { quotaRefundedAt: new Date() } });
        }
      }
      return claimed;
    });
    if (claimed.count === 0) {
      // Either no such submission, or it was already terminal — check which, since the caller
      // (the judge worker's HTTP callback) still needs a 404 for a genuinely unknown id.
      const exists = await prisma.submission.findUnique({ where: { id: submissionId }, select: { id: true } });
      if (!exists) throw new NotFoundException("Submission not found");
      // `applied: false` is what lets StuckSubmissionReaperService tell "I just marked this SE"
      // apart from "this was already terminal by the time I got to it (lost the race to a real
      // judge result)" — only the former should refund the user's submit quota.
      return { applied: false, detail: this.toPublicDetail((await this.findWithResults(submissionId))!, false) };
    }

    const updated = await this.findWithResults(submissionId);
    if (terminal && updated) await releaseWork(this.redis, updated.judgedOn === "SELF" ? "submit" : "remote", updated.userId, submissionId)
      .catch(() => this.logger.warn("Could not release judge admission; lease will expire"));
    const publicDetail = this.toPublicDetail(updated!, false);
    await this.redis.publish(submissionResultChannel(submissionId), JSON.stringify(publicDetail)).catch(() => this.logger.warn(`Result ${submissionId} saved; live notification unavailable`));
    if (!updated!.contestId) this.publishFeed();

    // After publishing, so a slow achievement evaluation never delays the verdict reaching the
    // live SSE stream — achievement/notification delivery is polled separately, not time-critical.
    if (dto.status === "AC") {
      await this.achievements.evaluateAfterAc(updated!.userId, updated!.problemId).catch(() => this.logger.warn(`Achievement evaluation pending for ${submissionId}`));
      // A first AC may complete an invite and earn the inviter Pro; the referral sweep retries.
      await evaluateInvitee(updated!.userId).catch(() => this.logger.warn(`Invite evaluation pending for ${submissionId}`));
    }

    return { applied: true, detail: publicDetail };
  }

  private canSeeSource(ownerId: string, requester: RequestUser | null): boolean {
    return !!requester && (requester.id === ownerId || requester.role === "ADMIN");
  }

  private async findWithResults(id: string) {
    return prisma.submission.findUnique({ where: { id } });
  }

  toPublicDetail(
    submission: NonNullable<Awaited<ReturnType<SubmissionsService["findWithResults"]>>>,
    includeSource: boolean,
  ) {
    return {
      id: submission.id,
      userId: submission.userId,
      problemId: submission.problemId,
      contestId: submission.contestId,
      languageKey: submission.languageKey,
      status: submission.status,
      verdict: submission.verdict,
      timeMs: submission.timeMs,
      memoryKb: submission.memoryKb,
      score: submission.score,
      createdAt: submission.createdAt,
      judgedAt: submission.judgedAt,
      // Gated the same as sourceCode (owner or admin only), not shown to arbitrary viewers: a
      // raw compiler stderr dump can echo back whatever the submitted source tried to have the
      // compiler print — including, in the worst case, local sandbox file contents pulled in via
      // an absolute-path #include — and GET /submissions/:id and its SSE stream are both
      // @OptionalAuth, so this was previously world-readable by submission id.
      ...(includeSource ? { compileError: submission.compileError, sourceCode: submission.sourceCode } : {}),
    };
  }
}
