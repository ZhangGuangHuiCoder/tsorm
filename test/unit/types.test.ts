// Type readability: editor hover and compiler errors should show short, named, model-field-ordered types,
// not internal assembly helper types; and use a virtual Program to verify key-only update type rejection boundaries.
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type * as TS from "typescript";
import { generateClient, parseSchema } from "../../src/schema/index.js";

const ts = createRequire(import.meta.url)("typescript") as typeof TS;
const casesFile = fileURLToPath(new URL("../types/display-cases.ts", import.meta.url));
/** An error sample file that only exists in memory, placed under test/types so it can use the same relative import path. */
const errorsFile = fileURLToPath(new URL("../types/__error-cases__.ts", import.meta.url));

const options: TS.CompilerOptions = {
  strict: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2022,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
};

/** A Program that can compile extra in-memory files, used for error message samples. */
function program(extra: Record<string, string> = {}): TS.Program {
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => {
    return name in extra ? ts.createSourceFile(name, extra[name], version) : getSourceFile(name, version, ...rest);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => {
    return name in extra || fileExists(name);
  };
  return ts.createProgram([casesFile, ...Object.keys(extra)], options, host);
}

/** Extract the display text for each variable inside each function in the sample file, matching what editor hover shows. Keys are `functionName.variableName`. */
function displayedTypes(): Map<string, string> {
  const p = program();
  const checker = p.getTypeChecker();
  const types = new Map<string, string>();
  const visit = (node: TS.Node, scope: string) => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      scope = node.name.text;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text !== "db") {
      const type = checker.getTypeAtLocation(node.name);
      // InTypeAlias expands the outermost alias one level, matching the definition shown when hovering on the type name.
      const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias;
      types.set(`${scope}.${node.name.text}`, checker.typeToString(type, undefined, flags));
    }
    ts.forEachChild(node, (child) => {
      return visit(child, scope);
    });
  };
  visit(p.getSourceFile(casesFile)!, "");
  return types;
}

/** Compile a snippet of code, return the concatenated text of each error (including nested details). */
function errorsOf(code: string): string[] {
  const source = `import { createClient } from '../fixtures/client.ts';\nconst db = createClient({ connection: 'postgresql://u:p@localhost/app' });\n${code}\nexport {};\n`;
  const p = program({ [errorsFile]: source });
  return ts.getPreEmitDiagnostics(p, p.getSourceFile(errorsFile)).map((d) => {
    return ts.flattenDiagnosticMessageText(d.messageText, "\n");
  });
}

// Internal helper types used when assembling result types; should not appear in the hover text of results.
const NOISE = [/Omit</, /Values</, /Projection</, /Omitted</, /Selected</, /GroupByResult</, /AggregateResult</, /WithOmit</, /WithVirtuals</, /& \{\}/, /\breadonly\b/];

describe("type display", () => {
  const types = displayedTypes();
  const get = (key: string) => {
    const text = types.get(key);
    if (text === undefined) {
      throw new Error(`no case ${key}`);
    }
    return text;
  };

  // Each result type is displayed as a flat object, without internal helper types
  test.each(
    [...types.keys()].filter((k) => {
      return k.startsWith("results.");
    }),
  )("%s hovers as a plain object type", (key) => {
    for (const pattern of NOISE) {
      expect(get(key)).not.toMatch(pattern);
    }
  });

  // Fields are ordered by model declaration order, relation fields come after scalar fields
  // Rows also carry the core active-row methods plus named relation readers; a row's own `update`
  // return is self-referential and collapses to `Promise<any>` on hover (the actual return stays fully typed).
  test("fields keep schema order", () => {
    expect(get("results.plain")).toBe(
      '{ id: number; email: string; name: string | null; role: "admin" | "member"; age: number | null; createdAt: Date; updatedAt: Date; update: (data: UserUpdate) => Promise<any>; delete: () => Promise<void>; forceDelete: () => Promise<void>; restore: () => Promise<void>; refresh: () => Promise<void>; following: RelationReader<Models, "User", "following">; posts: RelationReader<Models, "User", "posts">; reviewed: RelationReader<Models, "User", "reviewed">; profile: RelationReader<Models, "User", "profile">; comments: RelationReader<Models, "User", "comments">; followers: RelationReader<Models, "User", "followers">; attachments: RelationReader<Models, "User", "attachments">; }',
    );
    expect(get("results.omitted")).toStartWith("{ id: number; title: string; published: boolean; views: number;");
  });

  // Nested include relations are also expanded, field types remain correct
  test("nested relations are expanded with their field types", () => {
    const created = get("results.created");
    expect(created).toContain(
      'profile: { id: number; bio: string; userId: number; update: (data: ProfileUpdate) => Promise<any>; delete: () => Promise<void>; forceDelete: () => Promise<void>; restore: () => Promise<void>; refresh: () => Promise<void>; user: RelationReader<Models, "Profile", "user">; } | null',
    );
    expect(created).toContain(
      'tags: { id: number; name: string; update: (data: TagUpdate) => Promise<any>; delete: () => Promise<void>; forceDelete: () => Promise<void>; restore: () => Promise<void>; refresh: () => Promise<void>; posts: RelationReader<Models, "Tag", "posts">; }[]',
    );
  });

  // select and aggregate results only contain selected fields
  test("select and aggregates show exactly the chosen fields", () => {
    expect(get("results.selected")).toStartWith("{ email: string; posts: { title: string; update: (data: PostUpdate) => Promise<");
    expect(get("results.agg")).toBe("{ _count: number; _sum: { views: number | null; }; _avg: { views: number | null; }; }");
    expect(get("results.groups")).toBe("{ authorId: number; _count: { _all: number; }; _max: { views: number | null; }; }[]");
  });

  // Method signatures show named parameters and return types
  test("method hovers show named argument and result types", () => {
    expect(get("signatures.findMany")).toEndWith('(args?: FindArgs<Models, "User", P, I, O> | undefined) => Promise<Result<Models, "User", P, I, O>[]>');
    expect(get("signatures.create")).toEndWith('(args: CreateArgs<Models, "Post", P, I, O>) => Promise<Result<Models, "Post", P, I, O>>');
    expect(get("signatures.aggregate")).toEndWith("Promise<AggregateResult<PostRow, A, never>>");
    expect(get("signatures.updateMany")).toBe('(args: { where: Where<Models, "User">; data: UserScalarUpdate; }) => Promise<{ count: number; }>');
  });

  // Without virtual fields and global omit, client types directly reference Models;
  // $extend's signature intentionally references WithVirtuals/WithOmit; strip that member before asserting.
  test("the client refers to Models directly without empty wrappers", () => {
    const client = get("signatures.client");
    expect(client).toContain('user: ModelClient<Models, "User">');
    expect(client).toContain("$transaction<T>(fn: (tx: TxClient<Models>) => Promise<T>");
    expect(client.replace(/\$extend[\s\S]*\$capabilities/, "$capabilities")).not.toMatch(/WithOmit|WithVirtuals/);
  });

  // where fields use named filter types, relation filters are also named, and there are no empty & {}
  test("Where and OrderBy are built from named filters", () => {
    const where = get("inputs.whereInput");
    expect(where).toStartWith("{ id?: number | ComparableFilter<number> | undefined; email?: string | StringFilter<string> | undefined;");
    expect(where).toContain('posts?: ListRelationFilter<Where<Models, "Post">> | undefined');
    expect(where).toContain('profile?: RelationFilter<Where<Models, "Profile">> | undefined');
    expect(where).not.toContain("& {}");
    expect(get("inputs.accountWhereInput")).toContain("settings?: JsonFilter | undefined");
    expect(get("inputs.orderInput")).toStartWith("{ id?: SortOrder | undefined; email?: SortOrder | undefined;");
  });

  // Generated write types consist of named nested inputs
  test("generated write inputs refer to named nested inputs", () => {
    expect(get("inputs.userCreateInput")).toContain("posts?: UserCreatePostsInput | undefined");
    expect(get("inputs.postCreateInput")).toContain("author: PostCreateAuthorInput");
    expect(get("inputs.userUpdateInput")).toContain("posts?: UserUpdatePostsInput | undefined");
    for (const key of ["inputs.userCreateInput", "inputs.postCreateInput", "inputs.userUpdateInput"]) {
      expect(get(key)).not.toMatch(/AtLeastOne<|OneOf<|DistributiveOmit</);
    }
  });
});

describe("compiler error messages", () => {
  // When a required foreign key is missing, the error points to the foreign key field (the most common fix)
  test("a missing required relation names the foreign key", () => {
    const [message] = errorsOf("await db.post.create({ data: { title: 't' } });");
    expect(message).toMatch(/Property '"?authorId"?' is missing/);
  });

  // When both foreign key and relation fields are passed, the error says only one of them can be used
  test("passing both the foreign key and the relation names the rule", () => {
    const [message] = errorsOf("await db.post.create({ data: { title: 't', authorId: 1, author: { connect: { id: 1 } } } });");
    expect(message).toContain("Use either authorId or author, not both");
  });

  // When select is mixed with include / omit, the error says they cannot be combined
  test.each([
    ["include", "await db.user.findMany({ select: { email: true }, include: { posts: true } });"],
    ["omit", "await db.user.findMany({ select: { email: true }, omit: { name: true } });"],
  ])("select with %s names the rule", (_, code) => {
    const [message] = errorsOf(code);
    expect(message).toContain("select cannot be combined with include or omit");
    expect(message).not.toContain("type 'undefined'");
  });

  // Unknown fields still get a spelling suggestion
  test("unknown fields still get a spelling suggestion", () => {
    const [message] = errorsOf("await db.user.create({ data: { email: 'a', nam: 'x' } });");
    expect(message).toContain("Did you mean to write 'name'?");
  });
});

test("key-only update types reject immutable and unknown properties but permit relation updates", () => {
  const clientPath = fileURLToPath(new URL("../types/__self-review-client.ts", import.meta.url));
  const casePath = fileURLToPath(new URL("../types/__self-review-case.ts", import.meta.url));
  const generated = generateClient(parseSchema("model Pair { a: string b: string @@id(a, b) } model Owner { id: int @id @auto items: Item[] @via(owner) } model Item { id: int @id @auto owner: Owner }"), "../../src/index.js");
  const source = `import type { PairScalarUpdate, OwnerUpdate, OwnerScalarCreate } from './__self-review-client.js';
const immutable: PairScalarUpdate = { a: 'changed' };
const unknown: PairScalarUpdate = { unexpected: true };
const callable: PairScalarUpdate = () => {};
const empty: PairScalarUpdate = {};
const relation: OwnerUpdate = { items: { create: {} } };
const invalidBulk: OwnerScalarCreate = { id: 123 };
export { immutable, unknown, callable, empty, relation, invalidBulk };`;
  const virtual: Record<string, string> = { [clientPath]: generated, [casePath]: source };
  const p = program(virtual);
  const errors = ts.getPreEmitDiagnostics(p).filter((d) => {
    return d.file?.fileName === casePath;
  });
  expect(
    errors.map((d) => {
      return d.file!.getLineAndCharacterOfPosition(d.start!).line + 1;
    }),
  ).toEqual([2, 3, 4, 7]);
});
