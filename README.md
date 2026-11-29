<div align="center">

<img src="docs/public/logo.svg" alt="TSORM logo" width="120" />

# TSORM

**A type-safe TypeScript ORM with one API for MySQL/MariaDB and PostgreSQL.**

[![npm version](https://img.shields.io/npm/v/@ofis/tsorm.svg)](https://www.npmjs.com/package/@ofis/tsorm)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A5%2020.0-brightgreen.svg)](https://nodejs.org)

</div>

## Features

- **Inferred types** — `select`, `include` and relation writes are typed end to end
- **Multi-database** — bundled `mariadb` and `pg` drivers for MySQL 8.0.16+, MariaDB 10.6+, and PostgreSQL 14+
- **Versioned migrations** — `tsorm` CLI for schema diff, migrate, deploy and push
- **VS Code extension** — highlighting, diagnostics, formatting and completion for `.orm` files

## Documentation

- [Documentation site](https://tsorm.js.org/) · [中文文档站](https://tsorm.js.org/zh/)
- [Documentation Map](docs/guide/documentation.md) · [中文文档导航](docs/zh/guide/documentation.md)

## Install

```bash
npm install @ofis/tsorm
```

Requires Node.js 20.0+, the same floor as the bundled `mariadb` driver.

## Usage

`schema.orm`:

```ts
model User {
  id: int @id @auto
  email: string @unique
  posts: Post[] @via(author)
}

model Post {
  id: int @id @auto
  title: string
  author: User
}
```

Generate the client and create the tables in the MySQL database used below (any MySQL 8.0.16+, MariaDB 10.6+ or PostgreSQL 14+ server works the same way):

```bash
docker run --name tsorm-mysql -e MYSQL_ROOT_PASSWORD=test_password -e MYSQL_DATABASE=app -p 127.0.0.1:3306:3306 -d mysql:8.0
```

```bash
tsorm generate --schema schema.orm --out generated/client.ts
DATABASE_URL=mysql://root:test_password@127.0.0.1:3306/app tsorm push --schema schema.orm
```

```ts
import { createClient } from "./generated/client.ts";

const db = createClient({
  connection: "mysql://root:test_password@127.0.0.1:3306/app",
});

await db.user.create({
  data: { email: "alice@example.com", posts: { create: { title: "Hello" } } },
});
console.log(await db.user.findMany({ include: { posts: true } }));
await db.$close();
```

## Development

```bash
bun install
bun run build
```

| Command                   | Description                                                                       |
| ------------------------- | --------------------------------------------------------------------------------- |
| `bun test`                | Unit, integration and system tests; targets come from `TEST_DATABASES`            |
| `bun run test`            | Full regression; starts the `examples/compose.yaml` databases first, needs Docker |
| `bun run release [level]` | Tags the bumped version and pushes it for CI to publish                           |
| `bun run docs`            | Serves the docs locally (English `/`, 中文 `/zh/`)                                |

Unit tests run without a database; integration targets auto-join when reachable, and `TEST_DATABASES=postgres,mysql` pins them explicitly. See [Development & Validation](docs/guide/development.md) for the full workflow, connection variables and server coverage.
