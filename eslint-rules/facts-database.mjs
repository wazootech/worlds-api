/**
 * Reports SQL on the tables that hold facts when it runs on our own database,
 * from getDb(env) or env.DB. A world's facts can be in another database, which
 * factStore(env, world).db finds. Helpers that take a FactsDatabase are checked
 * by the type instead.
 */
const FACTS =
  /\b(FROM|INTO|UPDATE|JOIN|ON|TABLE)\s+(quads|chunks|chunks_fts|provenance|world_versions)\b/;
const HELPERS = new Set(["query", "queryOne", "execute"]);

/** What a variable was declared with, or the node itself. */
function declared(node, sourceCode) {
  if (node?.type !== "Identifier") return node;
  for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
    const [definition] = scope.set.get(node.name)?.defs ?? [];
    if (!definition) continue;
    const { id, init } = definition.node;
    return id?.type === "Identifier" && init ? init : node;
  }
  return node;
}

function isOurs(node) {
  if (node?.type === "MemberExpression") return node.property.name === "DB";
  return node?.type === "CallExpression" && node.callee.name === "getDb";
}

export default {
  meta: {
    type: "problem",
    messages: {
      facts:
        "Facts can be in another database: use factStore(env, world).db, not our own.",
    },
    schema: [],
  },
  create({ sourceCode, report }) {
    return {
      CallExpression(node) {
        const { callee, arguments: args } = node;
        const prepares = callee.property?.name === "prepare";
        if (!prepares && !HELPERS.has(callee.name)) return;
        const [database, sql] = prepares ? [callee.object, args[0]] : args;
        if (!sql || !isOurs(declared(database, sourceCode))) return;
        if (FACTS.test(sourceCode.getText(declared(sql, sourceCode)))) {
          report({ node, messageId: "facts" });
        }
      },
    };
  },
};
