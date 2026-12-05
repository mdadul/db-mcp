import { zValidator } from "@hono/zod-validator";
import { validationHook } from "@server/api/validation.ts";
import { UpdatePrivacySchema } from "@server/privacy/policy.ts";
import { getPrivacyPolicy, updatePrivacyPolicy } from "@server/privacy/store.ts";
import { Hono } from "hono";

export const privacyRoutes = new Hono()
  .get("/", async (c) => c.json(await getPrivacyPolicy()))
  .put("/", zValidator("json", UpdatePrivacySchema, validationHook), async (c) =>
    c.json(await updatePrivacyPolicy(c.req.valid("json"))),
  );
