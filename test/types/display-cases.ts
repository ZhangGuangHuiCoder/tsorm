// Type samples shown on editor hover — read and verified by test/unit/types.test.ts.
// Each const variable in each function is captured as a display case; to add a new scenario, just append one in the relevant function.
import { createClient, type Models, type PostCreate, type UserCreate, type UserUpdate } from "../fixtures/client.ts";
import type { OrderBy, Where } from "../../src/index.ts";

/** Query and write results: should appear as flat objects ordered by the model's field layout. */
export async function results() {
  const db = createClient({ connection: "postgresql://u:p@localhost/app" });
  const created = await db.user.create({
    data: { email: "a", profile: { create: { bio: "x" } }, posts: { create: [{ title: "t" }] } },
    include: { profile: true, posts: { include: { tags: true } } },
  });
  const plain = await db.user.findUniqueOrThrow({ where: { id: 1 } });
  const selected = await db.user.findMany({
    select: { email: true, posts: { select: { title: true } }, _count: true },
  });
  const omitted = await db.post.findFirst({ omit: { content: true } });
  const agg = await db.post.aggregate({
    _count: true,
    _sum: { views: true },
    _avg: { views: true },
  });
  const groups = await db.post.groupBy({
    by: ["authorId"],
    _count: { _all: true },
    _max: { views: true },
  });
  const page = await db.post.findManyAndCount({ select: { title: true } });
  return { created, plain, selected, omitted, agg, groups, page };
}

/** Method signatures and clients: should display short named types, not expanded internal definitions. */
export async function signatures() {
  const db = createClient({ connection: "postgresql://u:p@localhost/app" });
  const findMany = db.user.findMany;
  const create = db.post.create;
  const aggregate = db.post.aggregate;
  const updateMany = db.user.updateMany;
  const client = db;
  return { findMany, create, aggregate, updateMany, client };
}

/** Input types: filters, ordering, and generated write types should be composed of small named type aliases. */
export function inputs(where: Where<Models, "User">, accountWhere: Where<Models, "Account">, order: OrderBy<Models, "User">, userCreate: UserCreate, postCreate: PostCreate, userUpdate: UserUpdate) {
  const whereInput = where;
  const accountWhereInput = accountWhere;
  const orderInput = order;
  const userCreateInput = userCreate;
  const postCreateInput = postCreate;
  const userUpdateInput = userUpdate;
  return {
    whereInput,
    accountWhereInput,
    orderInput,
    userCreateInput,
    postCreateInput,
    userUpdateInput,
  };
}
