import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { asyncHandler } from "../../core/http/async-handler.js";
import { forbidden } from "../../core/http/api-error.js";
import { ok } from "../../core/http/response.js";
import { requireAuthContext } from "../../core/security/auth.context.js";
import { validateBody } from "../../core/validation/validate.js";
import { confirmIdentityLink, requestIdentityLink } from "./identity-link.service.js";

/** Mounted under /v1/auth/link after account authentication. */
export const identityLinkRouter = Router();

const contact = {
  mobile: z.string().regex(/^\+[1-9]\d{6,14}$/, "Enter a mobile number with country code").optional(),
  email: z.string().trim().email().max(254).optional()
};
const requestSchema = z.object(contact).refine(value => Boolean(value.mobile) !== Boolean(value.email), { message: "Enter either a mobile number or an email" });
const confirmSchema = z.object({ ...contact, otp: z.string().regex(/^\d{6}$/).optional(), id_token: z.string().min(20).optional() })
  .refine(value => value.id_token ? !value.mobile && !value.email && !value.otp : Boolean(value.otp) && Boolean(value.mobile) !== Boolean(value.email),
    { message: "Send the code with the mobile number or email, or a Google sign-in" });

function accountId(req: Parameters<typeof requireAuthContext>[0]) {
  const auth = requireAuthContext(req);
  if (auth.impersonation) throw forbidden("Support sessions cannot link logins");
  return auth.userId;
}

identityLinkRouter.post("/request", rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: true, legacyHeaders: false }), validateBody(requestSchema), asyncHandler(async (req, res) =>
  ok(res, await requestIdentityLink(accountId(req), req.body as z.infer<typeof requestSchema>))));

identityLinkRouter.post("/confirm", rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }), validateBody(confirmSchema), asyncHandler(async (req, res) =>
  ok(res, await confirmIdentityLink(accountId(req), req.body as z.infer<typeof confirmSchema>))));
