import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import prettier from 'prettier';

const root = fileURLToPath(new URL('../../', import.meta.url));
const header = '// Generated Scape Agent API contracts. Do not edit.\n';

/** Package only the agent contract and the room limits it uses, never host dependencies. */
export async function agentContractArtifacts() {
  const agent = await readFile(path.join(root, 'packages/shared/src/types/Agent.ts'), 'utf8');
  const room = await readFile(
    path.join(root, 'packages/shared/src/types/RoomTransport.ts'),
    'utf8',
  );
  const tree = ts.createSourceFile('RoomTransport.ts', room, ts.ScriptTarget.Latest, true);
  const names = new Set(['GRID', 'MAX_STATUS_TEXT_LENGTH']);
  const limits = tree.statements.filter(
    statement =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(declaration =>
        names.has(declaration.name.getText(tree)),
      ),
  );
  if (limits.length !== names.size)
    throw new Error('Missing canonical room limits for the agent contract');
  // Publish the literal room defaults without importing server-side grid types.
  const publicLimits = limits.map(statement => {
    const [declaration] = statement.declarationList.declarations;
    const value = declaration.initializer;
    if (!value || !(ts.isObjectLiteralExpression(value) || ts.isNumericLiteral(value)))
      throw new Error('Agent room limits must be standalone literals');
    const literal = value.getText(tree) + (ts.isObjectLiteralExpression(value) ? ' as const' : '');
    return `export const ${declaration.name.getText(tree)} = ${literal};`;
  });
  const source = `${publicLimits.join('\n')}\n${agent}`;
  const parsed = ts.createSourceFile('contracts.mts', source, ts.ScriptTarget.Latest, true);
  if (
    parsed.statements.some(
      statement =>
        ts.isImportDeclaration(statement) ||
        (ts.isExportDeclaration(statement) && statement.moduleSpecifier),
    )
  )
    throw new Error('The packaged agent wire contract must stay dependency-free');
  const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext };
  const declarations = ts.transpileDeclaration(source, {
    fileName: 'contracts.mts',
    compilerOptions: options,
  });
  if (declarations.diagnostics?.length)
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext(declarations.diagnostics, {
        getCurrentDirectory: () => root,
        getCanonicalFileName: name => name,
        getNewLine: () => '\n',
      }),
    );
  const implementationPath = path.join(root, 'packages/scape-agent-mcp/contracts.mjs');
  const declarationPath = path.join(root, 'packages/scape-agent-mcp/contracts.d.mts');
  const prettierOptions = (await prettier.resolveConfig(declarationPath)) ?? {};
  // prepack and the public formatter must produce identical shipping bytes.
  const implementation = await prettier.format(
    header + ts.transpileModule(source, { compilerOptions: options }).outputText,
    { ...prettierOptions, parser: 'babel', filepath: implementationPath },
  );
  const declaration = await prettier.format(header + declarations.outputText, {
    ...prettierOptions,
    parser: 'typescript',
    filepath: declarationPath,
  });
  const resolver = await readFile(
    path.join(root, 'packages/shared/src/agents/projectReference.ts'),
    'utf8',
  );
  const projectReference = await prettier.format(
    header + ts.transpileModule(resolver, { compilerOptions: options }).outputText,
    {
      ...prettierOptions,
      parser: 'babel',
      filepath: path.join(root, 'packages/scape-agent-mcp/project-reference.mjs'),
    },
  );
  return {
    'project-reference.mjs': projectReference,
    'contracts.mjs': implementation,
    'contracts.d.mts': declaration,
  };
}

export async function generateAgentContracts(check = false) {
  for (const [name, content] of Object.entries(await agentContractArtifacts())) {
    const target = path.join(root, 'packages/scape-agent-mcp', name);
    if (check) {
      if ((await readFile(target, 'utf8')) !== content)
        throw new Error(
          `${name} is stale. Run yarn workspace @scape-wtf/agent-mcp generate:contracts.`,
        );
    } else await writeFile(target, content);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some(arg => arg !== '--check'))
    throw new Error('Usage: agent-contracts.mjs [--check]');
  await generateAgentContracts(process.argv.includes('--check'));
}
