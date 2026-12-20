import {
  type Attestor,
  BINDING_PERIOD_SEC,
  bindingNonce,
  minuteOf,
  REGISTER_SCOPE,
} from "@flowgate/attestation";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "./errors.ts";

const RID = "^[a-z0-9][a-z0-9-]{1,62}$";

/** Largest accepted attestation payloads: Play Integrity tokens are a few KB, App Attest objects ~6 KB. */
export const ATTEST_BODY_LIMIT = 24_576;

/** JSON schema for `POST /v1/rooms/:rid/challenge` (`ChallengeRequest`; `{}` stays valid). */
export const challengeBodySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    attestation: {
      type: "object",
      required: ["platform", "token"],
      additionalProperties: false,
      properties: {
        platform: { enum: ["android", "ios"] },
        token: { type: "string", minLength: 1, maxLength: 16_384 },
        keyId: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
  },
} as const;

export interface AttestRouteDeps {
  attestor: Attestor | null;
  /** The caller's IP-prefix hash (same value as the challenge `ipp` claim). */
  ipp: (req: FastifyRequest) => string;
  now: () => number;
}

/**
 * - `GET  /v1/attest/nonce?rid=` → `{ nonce, expiresInSec }`: the request-binding nonce for this caller
 *   (omit `rid` for iOS key registration).
 * - `POST /v1/attest/ios/register` → 204: verifies an App Attest attestation and stores the key.
 * Both are off the enqueue/redeem hot path; registration touches PostgreSQL.
 */
export function registerAttestRoutes(app: FastifyInstance, deps: AttestRouteDeps): void {
  app.get<{ Querystring: { rid?: string } }>(
    "/v1/attest/nonce",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { rid: { type: "string", pattern: RID } },
        },
      },
    },
    async (req, reply) => {
      const minute = minuteOf(deps.now());
      reply.header("cache-control", "no-store");
      return {
        nonce: bindingNonce(req.query.rid ?? REGISTER_SCOPE, deps.ipp(req), minute),
        // Valid until the end of the next minute: at least one full period.
        expiresInSec: BINDING_PERIOD_SEC * 2 - (Math.floor(deps.now() / 1000) % BINDING_PERIOD_SEC),
      };
    },
  );

  app.post<{ Body: { keyId: string; attestation: string; challenge: string } }>(
    "/v1/attest/ios/register",
    {
      bodyLimit: ATTEST_BODY_LIMIT,
      schema: {
        body: {
          type: "object",
          required: ["keyId", "attestation", "challenge"],
          additionalProperties: false,
          properties: {
            keyId: { type: "string", minLength: 1, maxLength: 128 },
            attestation: { type: "string", minLength: 1, maxLength: 16_384 },
            challenge: { type: "string", minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!deps.attestor?.enabled) {
        throw new HttpError("BAD_REQUEST", { status: 404, message: "attestation is not enabled" });
      }
      const r = await deps.attestor.register(req.body, deps.ipp(req));
      if (r.ok) return reply.code(204).send();
      if (r.reason === "key_exists")
        throw new HttpError("ALREADY_USED", { message: "key already registered" });
      if (r.reason === "unavailable") {
        throw new HttpError("UNAVAILABLE", {
          message: "attestation unavailable",
          retryAfterSec: 2,
        });
      }
      // Reasons are not echoed to the caller (no oracle for forging attestations).
      throw new HttpError("BAD_REQUEST", { message: "attestation rejected" });
    },
  );
}
