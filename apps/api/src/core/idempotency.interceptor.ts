import { createHash } from "node:crypto";

import {
  BadRequestException,
  type CallHandler,
  ConflictException,
  type ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  type NestInterceptor,
  UnprocessableEntityException,
} from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { catchError, from, mergeMap, type Observable, of, throwError } from "rxjs";

import { DrizzleService } from "./drizzle.service.js";
import { idempotencyKeys } from "./schema.js";

/** Canonical JSON stringify with recursively sorted keys for deterministic SHA-256 hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function hashPayload(body: unknown): string {
  return createHash("sha256").update(canonicalJson(body ?? {})).digest("hex");
}

/**
 * Implements `spec/architecture.md` §5 (`ARCH-IDEMP`):
 * - Requires `Idempotency-Key` header (1..128 ASCII chars) on mutating tx routes.
 * - Scoped by `(idempotency_key, route, wallet_address)`.
 * - 409 Conflict (`Retry-After: 2`) while IN_PROGRESS.
 * - 422 Unprocessable Entity on payload hash mismatch.
 * - Replays stored response with `Idempotency-Replayed: true` when COMPLETED.
 * - Deletes IN_PROGRESS record on unexpected 5xx so clients can safely retry.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(DrizzleService) private readonly drizzle: DrizzleService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<{
      headers: Record<string, string | undefined>;
      path?: string;
      url?: string;
      body?: Record<string, unknown>;
    }>();
    const res = http.getResponse<{
      statusCode: number;
      setHeader: (name: string, val: string) => void;
      status: (code: number) => void;
    }>();

    const key = (req.headers["idempotency-key"] ?? "").trim();
    if (!key || key.length > 128 || !/^[\x21-\x7E]+$/.test(key)) {
      throw new BadRequestException({
        code: "IDEMPOTENCY_KEY_REQUIRED",
        message: "Valid ASCII Idempotency-Key header (1..128 chars) is required",
      });
    }

    const route = req.path ?? req.url ?? "unknown";
    const walletAddress =
      typeof req.body?.walletAddress === "string"
        ? req.body.walletAddress
        : typeof req.body?.changeAddress === "string"
          ? req.body.changeAddress
          : "anonymous";
    const requestHash = hashPayload(req.body ?? {});
    const isSubmit = route.includes("/tx/submit");
    const ttlMs = isSubmit ? 7 * 24 * 3600_000 : 24 * 3600_000;

    return from(this.acquireOrReplay(key, route, walletAddress, requestHash, ttlMs)).pipe(
      mergeMap((decision) => {
        if (decision.kind === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          if (decision.status) res.status(decision.status);
          return of(decision.body);
        }
        return next.handle().pipe(
          mergeMap((body) =>
            from(
              this.markCompleted(key, route, walletAddress, res.statusCode || 200, body),
            ).pipe(mergeMap(() => of(body))),
          ),
          catchError((err: unknown) => {
            if (err instanceof HttpException && err.getStatus() >= 400 && err.getStatus() < 500) {
              return from(
                this.markCompleted(key, route, walletAddress, err.getStatus(), err.getResponse()),
              ).pipe(mergeMap(() => throwError(() => err)));
            }
            return from(this.releaseInProgress(key, route, walletAddress)).pipe(
              mergeMap(() => throwError(() => err)),
            );
          }),
        );
      }),
    );
  }

  private async acquireOrReplay(
    idempotencyKey: string,
    route: string,
    walletAddress: string,
    requestHash: string,
    ttlMs: number,
  ): Promise<{ kind: "execute" } | { kind: "replay"; status: number; body: unknown }> {
    const db = this.drizzle.db;
    const existing = await db
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.idempotencyKey, idempotencyKey),
          eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.walletAddress, walletAddress),
        ),
      );

    if (existing.length > 0) {
      const row = existing[0]!;
      if (row.requestHash !== requestHash) {
        throw new UnprocessableEntityException({
          code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
          message: "Idempotency-Key was previously used with a different request payload",
        });
      }
      if (row.status === "IN_PROGRESS") {
        throw new ConflictException({
          code: "IDEMPOTENCY_IN_PROGRESS",
          message: "Request with this Idempotency-Key is currently in progress",
          retryAfterSeconds: 2,
        });
      }
      return {
        kind: "replay",
        status: row.responseStatus ?? 200,
        body: row.responseBody,
      };
    }

    await db.insert(idempotencyKeys).values({
      idempotencyKey,
      route,
      walletAddress,
      requestHash,
      status: "IN_PROGRESS",
      expiresAt: new Date(Date.now() + ttlMs),
    });

    return { kind: "execute" };
  }

  private async markCompleted(
    idempotencyKey: string,
    route: string,
    walletAddress: string,
    responseStatus: number,
    responseBody: unknown,
  ): Promise<void> {
    await this.drizzle.db
      .update(idempotencyKeys)
      .set({
        status: "COMPLETED",
        responseStatus,
        responseBody: (responseBody ?? {}) as Record<string, unknown>,
      })
      .where(
        and(
          eq(idempotencyKeys.idempotencyKey, idempotencyKey),
          eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.walletAddress, walletAddress),
        ),
      );
  }

  private async releaseInProgress(
    idempotencyKey: string,
    route: string,
    walletAddress: string,
  ): Promise<void> {
    await this.drizzle.db
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.idempotencyKey, idempotencyKey),
          eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.walletAddress, walletAddress),
        ),
      );
  }
}
