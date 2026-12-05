import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";

import { validationHook } from "@/api/validation.ts";
import { UpdatePrivacySchema } from "@/privacy/policy.ts";
import { getPrivacyPolicy, updatePrivacyPolicy } from "@/privacy/store.ts";

export const privacyRoutes = new Hono()
  .get("/", async (c) => c.json(await getPrivacyPolicy()))
  .put("/", zValidator("json", UpdatePrivacySchema, validationHook), async (c) =>
    c.json(await updatePrivacyPolicy(c.req.valid("json"))),
  );
