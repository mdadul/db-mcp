import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";

import { UpdatePrivacySchema } from "../../../privacy/policy.ts";
import { getPrivacyPolicy, updatePrivacyPolicy } from "../../../privacy/store.ts";
import { validationHook } from "../../validation.ts";

export const privacyRoutes = new Hono()
  .get("/", async (c) => c.json(await getPrivacyPolicy()))
  .put("/", zValidator("json", UpdatePrivacySchema, validationHook), async (c) =>
    c.json(await updatePrivacyPolicy(c.req.valid("json"))),
  );
