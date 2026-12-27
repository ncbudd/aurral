import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth, requireUserAccount } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { listeningMonth, monthInput } from "../../../services/listeningMonth.ts";
import { timeZone } from "../../shared/timeZone.ts";

// LOCAL PATCH (your listening): the signed-in listener's own month, nobody else's.
export default new Hono<AppEnv>()
  .basePath("/library")
  .get(
    "/listening/month",
    requireAuth,
    requireUserAccount,
    noCache,
    validate("query", v.object({ month: monthInput, timeZone })),
    (c) => {
      const { month, timeZone: zone } = c.req.valid("query");
      return c.json(listeningMonth(c.var.user, month, zone), 200);
    },
  );
