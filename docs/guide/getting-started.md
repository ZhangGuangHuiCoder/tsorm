---
description: Install TSORM, start a PostgreSQL database, define your first model, generate the client, and run a query.
---

# Getting Started

- This tutorial uses PostgreSQL and ends with a client that writes and queries data.
- MySQL / MariaDB works the same way — swap the connection URL.

## Prerequisites

- Node.js 22 or later
- PostgreSQL 14+, MySQL 8.0.16+ or MariaDB 10.6+; the quickest way is Docker:

::: code-group

```bash [PostgreSQL]
docker run -d -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=demo -p 5432:5432 postgres:14
```

```bash [MySQL]
docker run -d -e MYSQL_ALLOW_EMPTY_PASSWORD=yes -e MYSQL_DATABASE=demo -p 3306:3306 mysql:8.0
```

```bash [MariaDB]
docker run -d -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=yes -e MARIADB_DATABASE=demo -p 3306:3306 mariadb:10.6
```

:::

## Install

::: code-group

```bash [npm]
npm install @ofis/tsorm
```

```bash [pnpm]
pnpm add @ofis/tsorm
```

```bash [yarn]
yarn add @ofis/tsorm
```

```bash [bun]
bun add @ofis/tsorm
```

:::

- The `mariadb` and `pg` clients ship with the package.
- Installing also provides the `tsorm` command — see [CLI](../reference/cli/overview.md).

## Define Models

```ts
model User {
  id: int @id @auto
  email: string @unique
  name?: string
  posts: Post[] @via(author)
}

model Post {
  id: int @id @auto
  title: string
  published: boolean = false
  createdAt: datetime = now()
  author: User
}
```

- `Post.author` auto-generates the foreign key `authorId`
- `User.posts` points back via `@via(author)`, so the foreign key is not declared twice.

## Generate the Client

```bash
tsorm generate --schema schema.orm --out generated/client.ts
```

## Create the Tables

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:5432/demo tsorm push
```

- `push` is for prototyping
- Real projects manage schema changes with [versioned migrations](../databases/migrations.md).

## Write and Query

```ts
import { createClient } from "./generated/client.ts";

const db = createClient({
  connection: "postgresql://postgres@127.0.0.1:5432/demo",
});

try {
  await db.user.create({
    data: {
      email: "alice@example.com",
      posts: { create: { title: "Hello ORM" } },
    },
  });

  const users = await db.user.findMany({
    where: { posts: { some: { published: false } } },
    include: { posts: { take: 3, orderBy: { id: "desc" } } },
  });
  console.log(users);
} finally {
  await db.$close();
}
```

```bash
node main.ts
```

## Next Steps

- [Schema](../schema/overview.md): field types, relations, and constraints; core operations in [Queries](../client/queries.md), [Create](../client/create.md), [Update](../client/update.md), [Delete](../client/delete.md)
