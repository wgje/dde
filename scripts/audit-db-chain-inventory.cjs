#!/usr/bin/env node
'use strict';
// Read-only catalog/source inventory. Writes only the explicitly selected report.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const ts = require('typescript');
const args = process.argv.slice(2);
const readArg = (flag, fallback) => { const at = args.indexOf(flag); return at < 0 ? fallback : args[at + 1]; };
const root = path.resolve(readArg('--root', process.cwd()));
const catalogPath = path.resolve(readArg('--catalog', 'D:/Code/dde-snapshots/db-chain-remediation-20261201/catalog-normalized-before.json'));
const output = readArg('--out', null);
const deployedRoot = path.resolve(readArg('--edge-root', 'D:/Code/dde-snapshots/db-chain-remediation-20261201/edge-before/supabase/functions'));
const catalogBytes = fs.readFileSync(catalogPath);
const catalog = JSON.parse(catalogBytes.toString('utf8').replace(/^\uFEFF/, ''));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const md5 = value => crypto.createHash('md5').update(value).digest('hex');
const norm = value => String(value ?? '').replace(/\r\n/g, '\n');
const unique = values => [...new Set(values)].sort();
const esc = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const tick = value => '`' + esc(value) + '`';
const list = values => values.length ? values.map(tick).join(', ') : '—';
const relative = file => path.relative(root, file).replace(/\\/g, '/');
const sourceFiles = [];
const edges = [];
const dynamic = [];
const sources = new Map();
const walk = directory => {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return /^(?:node_modules|\.git|\.codegraph|dist|coverage|__pycache__)$/.test(entry.name) ? [] : walk(file);
    return [file];
  });
};
const deployedIndexes = walk(deployedRoot).filter(file => path.basename(file) === 'index.ts' && path.relative(deployedRoot, file).split(path.sep).length === 2 && !path.relative(deployedRoot, file).startsWith('_'));
const runtime = walk(path.join(root, 'src')).concat(walk(path.join(root, 'supabase/functions')), deployedIndexes)
  .filter(file => /\.(?:ts|tsx|js|mjs|cjs)$/.test(file))
  .filter(file => !/(?:^|[\\/])(?:tests?|__tests__)(?:[\\/])|\.(?:spec|test)\.|spec-helpers?|test-helpers?|\.d\.ts$/.test(file));
const functions = catalog.functions;
const names = new Set(functions.map(f => f.name));
const tableNames = new Set(catalog.tables.map(t => t.name));
for (const file of runtime.sort()) {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  const isDeployed = file.startsWith(deployedRoot + path.sep);
  const rel = isDeployed ? 'deployed-edge/' + path.relative(deployedRoot, file).replace(/\\/g, '/') : relative(file);
  sources.set(rel, text);
  sourceFiles.push({ path: rel, sha256: sha(bytes) });
  const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const constants = new Map();
  const collect = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))) constants.set(node.name.text, node.initializer.text);
    ts.forEachChild(node, collect);
  };
  collect(parsed);
  const unwrap = node => {
    let result = node;
    while (ts.isAsExpression(result) || ts.isTypeAssertionExpression(result) || ts.isParenthesizedExpression(result) || ts.isNonNullExpression(result)) result = result.expression;
    return result;
  };
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression.getText(parsed);
      const routedRpc = method === 'invokeRpc' && rel === 'src/services/sync-rpc-client.service.ts';
      const kind = method === 'rpc' || routedRpc ? 'rpc' : method === 'invoke' && /functions$/.test(receiver) ? 'edge' : method === 'from' && receiver !== 'Array' ? (/\bstorage$/.test(receiver) ? 'bucket' : 'table') : null;
      if (kind && node.arguments[0]) {
        const argument = unwrap(node.arguments[0]);
        const literal = ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument) ? argument.text : ts.isIdentifier(argument) ? constants.get(argument.text) : null;
        const location = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
        const base = { kind, file: rel, line: location.line + 1, sourceSha256: sha(bytes), surface: isDeployed ? 'deployed-edge-source' : rel.startsWith('supabase/functions/') ? 'edge-source' : 'app-source', via: routedRpc ? 'SyncRpcClientService.invokeRpc -> guarded client.rpc(name)' : method };
        if (literal) edges.push({ ...base, target: literal });
        else if (!literal && (kind === 'rpc' || kind === 'edge' || /(?:supabase|client)/i.test(receiver))) dynamic.push({ ...base, expression: argument.getText(parsed).slice(0, 180) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
}
const sqlBody = definition => {
  const match = /\bAS\s+(\$[A-Za-z0-9_]*\$)([\s\S]*?)\1/i.exec(definition);
  return match ? norm(match[2]) : norm(definition);
};
const cleanSql = value => value.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
const quotedName = name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const functionInfo = functions.map(fn => {
  const body = sqlBody(fn.definition);
  const text = cleanSql(body);
  return { ...fn, body, definitionMd5: fn.md5, bodyMd5: md5(norm(body)),
    calls: [...names].filter(name => name !== fn.name && new RegExp(`\\b(?:public\\.)?${quotedName(name)}\\s*\\(`, 'i').test(text)),
    tables: [...tableNames].filter(name => new RegExp(`\\b${quotedName(name)}\\b`, 'i').test(text)),
    dynamicSql: /\bEXECUTE\b/i.test(text),
  };
});
const fnByName = new Map(functionInfo.map(fn => [fn.name, fn]));
const sqlCalls = text => unique([...names].filter(name => new RegExp(`\\b(?:public\\.)?${quotedName(name)}\\s*\\(`, 'i').test(cleanSql(text))));
const triggers = catalog.triggers.map(trigger => ({ ...trigger,
  schemaTable: (/\bON\s+([^\s]+)/i.exec(trigger.definition)?.[1] ?? trigger.table).replace(/"/g, ''),
  functionName: trigger.function.replace(/^public\./, '').replace(/\(.*/, ''),
}));
const policies = catalog.policies.map(policy => ({ ...policy,
  calls: sqlCalls(`${policy.qual ?? ''} ${policy.with_check ?? ''}`),
  identitySignals: unique([/auth\.uid\(/i.test(`${policy.qual} ${policy.with_check}`) ? 'auth.uid' : null,
    /owner_id/i.test(`${policy.qual} ${policy.with_check}`) ? 'owner_id' : null,
    /user_id/i.test(`${policy.qual} ${policy.with_check}`) ? 'user_id' : null].filter(Boolean)),
}));
const cron = catalog.cron.map(job => ({ ...job, calls: sqlCalls(job.command),
  edgeTargets: unique([...job.command.matchAll(/\/functions\/v1\/([A-Za-z0-9_-]+)/g)].map(m => m[1])), commandSha256: sha(job.command),
}));
const inbound = name => ({
  source: edges.filter(edge => edge.kind === 'rpc' && edge.target === name),
  functions: functionInfo.filter(fn => fn.calls.includes(name)).map(fn => fn.name),
  triggers: triggers.filter(trigger => trigger.functionName === name).map(trigger => `${trigger.schemaTable}.${trigger.name}`),
  policies: policies.filter(policy => policy.calls.includes(name)).map(policy => `${policy.schemaname}.${policy.tablename}.${policy.policyname}`),
  cron: cron.filter(job => job.calls.includes(name)).map(job => job.name),
});
const executeRoles = acl => acl === null ? ['PUBLIC(default)'] : unique((acl ?? []).filter(item => item.split('/')[0].includes('X')).map(item => item.split('=')[0] || 'PUBLIC'));
const sourceRef = edge => `${edge.file}:${edge.line}`;
const status = name => {
  const inlets = inbound(name);
  if (inlets.source.length) return 'STATIC_SOURCE_RPC';
  if (inlets.cron.length) return 'CRON';
  if (inlets.triggers.length) return 'TRIGGER_ONLY';
  if (inlets.policies.length) return 'POLICY_HELPER';
  if (inlets.functions.length) return 'SQL_INTERNAL';
  return 'NO_STATIC_INGRESS';
};
const migrationFiles = walk(path.join(root, 'supabase/migrations')).filter(file => /[\\/]\d{14}_[^\\/]+\.sql$/.test(file) && !/[\\/]archive[\\/]/.test(file));
const localVersions = new Map(migrationFiles.map(file => [path.basename(file).slice(0, 14), relative(file)]));
const localDeclarations = [];
for (const file of migrationFiles) {
  const text = norm(fs.readFileSync(file, 'utf8'));
  const pattern = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:"?public"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\([\s\S]*?\bAS\s+(\$[A-Za-z0-9_]*\$)([\s\S]*?)\2/gi;
  for (const match of text.matchAll(pattern)) localDeclarations.push({ name: match[1], md5: md5(match[3]), file: relative(file), line: text.slice(0, match.index).split('\n').length - 1 + 1 });
}
const sourceMatches = fn => localDeclarations.filter(d => d.name === fn.name && d.md5 === fn.bodyMd5);
const synonymousMatches = fn => localDeclarations.filter(d => d.name === fn.name.replace(/__unguarded_20260628$/, '') && d.name !== fn.name && d.md5 === fn.bodyMd5);
const localNameAliases = entry => migrationFiles.filter(file => { const stem=path.basename(file).replace(/^\d{14}_/,'').replace(/\.sql$/,''); return stem===entry.name || stem.startsWith(entry.name+'_') || entry.name.startsWith(stem+'_'); }).map(relative);
const unmatchedLedger = catalog.ledger.filter(entry => !localVersions.has(entry.version));
const pendingLocal = [...localVersions].filter(([version]) => !catalog.ledger.some(entry => entry.version === version));
const edgeSnapshot = [
  ['widget-summary',17,false,'44e3bbe7f523b4ef972aaf96761c33682e65911be9af0f5dfd203b68e792883c'],
  ['backup-cleanup',5,true,'bef8179911934454f3ddd6a1a6ca300fc3310e45fbb87d668be2b999b6efccc4'],
  ['cleanup-attachments',4,false,'30cf7d1ce2bbc0de787efec5a5f366748958706bc07b286edae87ce1db13c142'],
  ['transcribe',9,false,'c1e2fa96de1e6bf8dea3a55c961b0967a50a18c03fc5b075ae8dc2f3f928e59a'],
  ['backup-restore',10,true,'7dce2d837791fdc8e63fb64e16b3c0630d10b00105b61e0221fcf819932242f8'],
  ['widget-register',7,false,'8cfc7d7a9809b7171f719879c0163a175b60977a7e6bcf512223fba0e4e52e67'],
  ['virus-scan',2,false,'ec031118819540be8855cee02cceeeb8f2227ec705910539f0004e633b8247ea'],
  ['widget-focus-action',10,false,'6bd848802ed13a51fc816290f7fdfd56bc250cb8b6058d9862933ff19b5fa46b'],
  ['widget-notify',22,false,'eab6d1fa4286e53e08d9bcb0ea78dd69a201b4abce9c692bdbabd60dc3bcb37d'],
  ['backup-full',6,true,'f3c6d259d7cb3dab11ab2bfdb094be18323f13b84f8112f93ee6723c34c9d877'],
  ['backup-incremental',6,true,'d4ae2b54e122bb861bdd261c3b560b4ea32f14c60e3b2b88e13894fc38affe62'],
  ['widget-black-box-action',9,false,'fadbc63b5d609ae59c7bf90914a91bf7f0a9a3d42fb6f795c7dcdc7188cb48fe'],
].map(([name,version,verifyJwt,archiveSha256]) => ({name,version,verifyJwt,archiveSha256}));
const groups = [
  ['sync-rpc', /^(?:sync_|verify_sync_)/, 'App mutation/replay adapters → public sync RPC → preserved helper/resolver → domain tables + sync_operation_log; offline-command domain apply enters the same RPCs.'],
  ['attachment', /^(?:append_task_attachment|attachment_|claim_attachment|claim_due_attachment|claim_task_attachment|complete_attachment|fail_attachment|guard_retired|retire_attachment|release_task_attachment|remove_task_attachment)/, 'App/Edge attachment paths → retirement/claim helpers and storage policies → tasks metadata + cleanup jobs/retirements/scans → cleanup-attachments / virus-scan.'],
  ['widget', /^(?:apply_widget|consume_widget|invoke_widget|widget_|cleanup_widget)/, 'Widget HTTP actions/summary/register → service-only DB helpers → devices/instances/receipts/focus/black-box → notify webhook + bounded receipt/operational retention.'],
  ['read', /^(?:get_|list_|batch_get|current_user_id|is_task_tombstoned|is_connection_tombstoned|user_has|user_is)/, 'App probes/read fallback → invoker RPC or owner helper → owner-scoped domain rows / tombstones; aggregate/function grants and row policies remain separate checks.'],
  ['purge-retention', /^(?:purge_|cleanup_|archive_old|invoke_cleanup|migrate_)/, 'Explicit owner purge / postgres cron / service maintenance → domain deletes or cleanup queue → audit/retirement/retention; legacy migrations are not assumed active from name alone.'],
  ['trigger-domain', /.*/, 'Direct table writes / auth context / FK actions → BEFORE/AFTER triggers → domain/audit/command projection; non-public platform trigger implementations are outside the 119-function source denominator.'],
];
const assigned = new Map();
for (const fn of functionInfo) assigned.set(fn.name, groups.find(([,pattern]) => pattern.test(fn.name))[0]);
const noIngress = functionInfo.filter(fn => status(fn.name) === 'NO_STATIC_INGRESS');
const missingRpc = edges.filter(edge => edge.kind === 'rpc' && !names.has(edge.target));
const missingTables = edges.filter(edge => edge.kind === 'table' && !tableNames.has(edge.target));
const declaredSchemas = unique(triggers.map(trigger => trigger.schemaTable.split('.')[0]));
const fingerprint = sha(sourceFiles.map(file => `${file.path}\0${file.sha256}\n`).join(''));
const gitSha = childProcess.execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
const syntheticChecks = [];
if (args.includes('--synthetic')) {
  const vm = require('node:vm');
  const restoreFile=path.join(deployedRoot,'backup-restore/index.ts');
  const restoreSource=fs.readFileSync(restoreFile,'utf8');
  const restoreAst=ts.createSourceFile(restoreFile,restoreSource,ts.ScriptTarget.Latest,true);
  const restoreStatements=[...restoreAst.statements].filter(node=>!ts.isImportDeclaration(node));
  const restorePrinter=ts.createPrinter();
  const restoreClean=restoreStatements.map(node=>restorePrinter.printNode(ts.EmitHint.Unspecified,node,restoreAst)).join('\n');
  const restoreJs=ts.transpileModule(restoreClean,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
  let restoreHandler;
  const fakeRows=[{id:'synthetic-backup',type:'full',backup_completed_at:'2026-12-01T00:00:00Z',project_count:1,task_count:1,connection_count:0,size_bytes:12,encrypted:false,validation_passed:true}];
  const filters=[];
  const dbCalls=[];
  const fakeDb={from(table){dbCalls.push(table);return {select(){return this;},eq(){return this;},or(value){filters.push(value);return this;},order(){return this;},limit:async()=>({data:fakeRows,error:null})};}};
  vm.runInNewContext(restoreJs,{
    Deno:{env:{get:name=>({SUPABASE_URL:'https://synthetic.invalid',SUPABASE_SERVICE_ROLE_KEY:'synthetic-service-role'}[name])},serve:handler=>{restoreHandler=handler;}},
    createClient:()=>fakeDb,Response,Request,console:{error(){},log(){},warn(){}},TextEncoder,TextDecoder,crypto:globalThis.crypto,setTimeout,clearTimeout,
  },{timeout:5000,filename:'deployed-backup-restore.synthetic.js'});
  const claimedVictim='90c00200-0000-4000-8000-000000000002';
  const request=new Request('https://synthetic.invalid/functions/v1/backup-restore',{method:'POST',headers:{Authorization:'Bearer synthetic-caller-A','Content-Type':'application/json'},body:JSON.stringify({action:'list',userId:claimedVictim})});
  syntheticChecks.push(Promise.resolve(restoreHandler(request)).then(async response=>{
    const payload=await response.json();
    if(response.status!==200 || !filters.includes('user_id.is.null,user_id.eq.'+claimedVictim) || !Array.isArray(payload.recoveryPoints))throw new Error('backup restore source counterexample no longer reproduces');
    return {id:'inventory-backup-owner-binding',status:'SOURCE_HANDLER_COUNTEREXAMPLE_CONFIRMED',httpStatus:response.status,claimedUserReachesServiceRoleQuery:true,tables:dbCalls,scope:'exact downloaded index handler with fake DB; gateway-valid caller prerequisite remains external; no network'};
  }));
  const transcribeFile=path.join(deployedRoot,'transcribe/index.ts');
  const transcribeSource=fs.readFileSync(transcribeFile,'utf8');
  const transcribeAst=ts.createSourceFile(transcribeFile,transcribeSource,ts.ScriptTarget.Latest,true);
  const quota=transcribeAst.statements.flatMap(statement=>ts.isVariableStatement(statement)?[...statement.declarationList.declarations]:[]).find(declaration=>ts.isIdentifier(declaration.name)&&declaration.name.text==='DAILY_QUOTA_PER_USER');
  const quotaLimit=quota && quota.initializer && ts.isNumericLiteral(quota.initializer)?Number(quota.initializer.text):null;
  if(quotaLimit!==999999)throw new Error('downloaded transcribe quota counterexample changed');
  const baseline=fs.readFileSync(path.join(root,'AGENTS.md'),'utf8');
  if(!/DAILY_QUOTA[^\n]*50/.test(baseline))throw new Error('local daily quota baseline 50 not established');
  syntheticChecks.push(Promise.resolve({id:'inventory-transcription-quota',status:'SOURCE_CONTRACT_COUNTEREXAMPLE_CONFIRMED',deployedIndexLimit:quotaLimit,repositoryBaseline:50,atomicConsumeRpcCalled:/\.rpc(?:<[^>]+>)?\(\s*['"]consume_transcription_quota/.test(transcribeSource),scope:'exact deployed index AST constant and callsite analysis; no provider request'}));
}

const lines = [];
const add = (...text) => lines.push(...text);
add('# Database chain inventory — 2026-12-01', '',
  '**Status: INVENTORY_RECORDED / BEHAVIOR_UNVERIFIED / NO_RELEASE.** This is a finite catalog/source map, not a claim that every business chain or current deployment has passed.', '',
  `Catalog: \`${catalogPath.replace(/\\/g,'/')}\`; captured \`${catalog.captured_at}\`; SHA-256 \`${sha(catalogBytes)}\`. Project binding was reconfirmed through Supabase MCP as \`fkhihclpghmmtbbywvoj\` on 2026-12-01.`, '',
  `Source root: \`${root.replace(/\\/g,'/')}\`; HEAD \`${gitSha}\`. Pending concurrent changes are included only as individually read bytes; this is not an atomic checkout snapshot. Runtime scan: ${sourceFiles.length - deployedIndexes.length} candidate non-test TS/JS files + ${deployedIndexes.length} downloaded deployed index.ts files; fingerprint \`${fingerprint}\`. Generated \`${new Date().toISOString()}\`.`, '',
  'Direct CodeGraph was attempted first. Its fixed DDE root cannot stand for this candidate. Exact-root adapter attempt is recorded in `inventory-context-worker.log`: usable base context was returned (`contextUsable=true`, partial), then the MCP log guard returned exit 1. Preserve the existing `context-before.log`/`doctor-before.json` provenance; no semantic overlay success is claimed. The ledger/catalog and this conservative source scan are the evidence for this inventory. No MCP/index/config repair was performed.', '',
  '## Denominators and evidence limits', '',
  '| Surface | Finite denominator | Evidence and limit |', '|---|---:|---|',
  `| public functions | ${functions.length} | Every signature appears below; lexical SQL edges do not prove execution. |`,
  `| public base tables / views | ${catalog.tables.filter(t=>t.kind==='r').length} / ${catalog.views.length} | All named below; ${catalog.tables.length} relations must not be reported as ${catalog.tables.length} tables. |`,
  `| captured user triggers | ${triggers.length} | ${declaredSchemas.map(schema=>`${schema}=${triggers.filter(t=>t.schemaTable.startsWith(schema+'.')).length}`).join(', ')}; auth=0 in this supplied capture. Internal FK/platform triggers are not counted here. |`,
  `| policies | ${policies.length} | Every schema/table/policy/command and helper edge appears below; row conditions still need behavioral auth tests. |`,
  `| cron jobs | ${cron.length} | All jobs named; active metadata does not prove delivery/success. |`,
  `| deployed Edge Functions | ${edgeSnapshot.length} | Names/version/JWT/archive digest freshly read via MCP; deployed index files are separately scanned; shared files were overwritten across downloads and are excluded from per-bundle parity. |`,
  `| production ledger / active local files | ${catalog.ledger.length} / ${migrationFiles.length} | Exact version identity compared; statement MD5 is not assumed equal to a file MD5. |`, '',
  'Status meanings: `STATIC_SOURCE_RPC` = a literal local runtime caller was found; `CRON`, `TRIGGER_ONLY`, `POLICY_HELPER`, `SQL_INTERNAL` = named indirect ingress; `NO_STATIC_INGRESS` = unresolved, privileged/manual, dynamic, external, or retired candidate. None means “zero production callers.” Every row remains `RUNTIME_UNVERIFIED` unless a separate task-bound behavioral receipt is linked.', '',
  'The scan uses TypeScript AST for `.rpc`, `.functions.invoke`, and known-table `.from` literals, plus same-file literal constants, transparent TypeScript assertions, and the reviewed SyncRpcClientService.invokeRpc-to-client.rpc dispatch seam. Dynamic dispatch expressions are listed separately. SQL call/table edges are conservative lexical references in installed definitions; dynamic SQL, SQL name resolution, branch reachability, grants, owner visibility and actual workloads need independent verification.', '',
  '## Named chain groups', '');
for (const [id,,description] of groups) {
  const members=functionInfo.filter(fn=>assigned.get(fn.name)===id).map(fn=>fn.name);
  add(`### ${id} — ${members.length} functions`, '', description, '', '**Complete function members:** '+list(members)+'.', '');
}
add('## Function-by-function ingress, side effects and source identity', '',
  'Each `tables` cell is a referenced-table token set, not a verified read/write set. An empty cell is not a proof of purity. The supplied catalog `md5` hashes the full pg_get_functiondef text. This report separately computes CRLF-to-LF-normalized body MD5. Local source matches compare that body MD5 against explicit active-migration function bodies, independent of migration version/name; dynamic patches may have no explicit-body match.', '',
  '| Installed signature / group | Ingress status; named direct source or indirect members | SQL calls → tables | EXECUTE roles; definer | Normalized body MD5 / full definition MD5 / explicit local body match |', '|---|---|---|---|---|');
for (const fn of functionInfo) {
  const inlet=inbound(fn.name);
  const refs=[...inlet.source.map(sourceRef),...inlet.functions.map(name=>'SQL:'+name),...inlet.triggers.map(name=>'TRG:'+name),...inlet.policies.map(name=>'RLS:'+name),...inlet.cron.map(name=>'CRON:'+name)];
  const matches=[...sourceMatches(fn),...synonymousMatches(fn)];
  add(`| ${tick(fn.signature)} / ${assigned.get(fn.name)} | ${tick(status(fn.name))}; ${list(refs)} | ${list(fn.calls)} → ${list(fn.tables)}${fn.dynamicSql?' (dynamic SQL present)':''} | ${list(executeRoles(fn.acl))}; ${fn.security_definer?'DEFINER':'INVOKER'} | ${tick(fn.bodyMd5)} / ${tick(fn.definitionMd5)}; ${matches.length?list(matches.map(m=>m.file+':'+m.line)):'NO_EXPLICIT_BODY_MATCH'} |`);
}
add('', '## Tables, policies, triggers and cleanup/outbox associations', '',
  'Names containing `cleanup`, `retention`, `purge`, `archive` and their references identify candidate exits. They do not prove a row is eligible, storage is retired, a worker is scheduled or the last execution succeeded.', '',
  '| public relation | kind; RLS / FORCE | Runtime table callers | Installed referencing functions | Exact policy / trigger members | Candidate outbox or retention exits |', '|---|---|---|---|---|---|');
for (const table of catalog.tables) {
  const refs=functionInfo.filter(fn=>fn.tables.includes(table.name));
  const policyNames=policies.filter(p=>p.schemaname==='public' && p.tablename===table.name).map(p=>p.policyname);
  const triggerNames=triggers.filter(t=>t.schemaTable==='public.'+table.name).map(t=>t.name);
  const exits=refs.filter(fn=>/cleanup|retire|purge|archive|quarantine/i.test(fn.name)).map(fn=>fn.name);
  add(`| ${tick(table.name)} | ${table.kind==='v'?'view':'table'}; ${table.rls}/${table.force_rls} | ${list(edges.filter(e=>e.kind==='table' && e.target===table.name).map(sourceRef))} | ${list(refs.map(fn=>fn.name))} | RLS ${list(policyNames)}; TRG ${list(triggerNames)} | ${list(exits)} |`);
}
add('', '## Complete trigger ledger', '', '| Schema.table / trigger | Enabled / timing-action / definition digest | Function and public-catalog reachability |', '|---|---|---|');
for (const trigger of triggers) add(`| ${tick(trigger.schemaTable+'.'+trigger.name)} | ${tick(trigger.enabled)}; ${tick(/\b(?:BEFORE|AFTER|INSTEAD OF)\s+[\s\S]*?\s+ON\s+/i.exec(trigger.definition)?.[0]?.replace(/\s+ON\s+$/i,'') ?? 'UNPARSED')}; ${tick(sha(trigger.definition))} | ${tick(trigger.function)}; ${names.has(trigger.functionName)?'PUBLIC_FUNCTION_ABOVE':'PLATFORM_FUNCTION_OUTSIDE_PUBLIC_DENOMINATOR'} |`);
add('', '## Complete policy ledger', '', '| Identity | Command / roles / permissive | Installed helper edges / direct identity tokens | Condition SHA-256 |', '|---|---|---|---|');
for (const policy of policies) add(`| ${tick(policy.schemaname+'.'+policy.tablename+'.'+policy.policyname)} | ${tick(policy.cmd)} / ${list(policy.roles ?? [])} / ${tick(policy.permissive)} | ${list(policy.calls)} / ${list(policy.identitySignals)} | ${tick(sha(JSON.stringify([policy.qual,policy.with_check])))} |`);
add('', '## Complete cron ledger', '', 'SQL text is represented by a digest and named invocations; no embedded authorization/secret material is printed.', '', '| Job | Active / schedule / SQL user | Named SQL / Edge target | Command SHA-256 |', '|---|---|---|---|');
for (const job of cron) add(`| ${tick(job.name)} | ${job.active} / ${tick(job.schedule)} / ${tick(job.username)} | ${list(job.calls)} / ${list(job.edgeTargets)} | ${tick(job.commandSha256)} |`);
add('', '## Complete Edge ledger and local entry/exit edges', '',
  'All 12 were ACTIVE at MCP readback on 2026-12-01. `verify_jwt=false` requires reviewing each function’s explicit auth/token path; it is not by itself an auth bypass. Archive SHA is the deployed bundle digest returned by MCP, not a hash of local index.ts. Android/widget and webhook/external callers may have no literal web-app invocation.', '',
  '| Edge / deployed version / verify_jwt | Literal local invoke callers | Candidate RPC / deployed-index RPC → direct deployed table tokens | Archive SHA-256 / deployed index SHA-256 / local index parity |', '|---|---|---|---|');
for (const edge of edgeSnapshot) {
  const prefix='supabase/functions/'+edge.name+'/';
  const calls=edges.filter(e=>e.file.startsWith(prefix));
  const deployedCalls=edges.filter(e=>e.file.startsWith('deployed-edge/'+edge.name+'/'));
  const deployedIndex=sourceFiles.find(f=>f.path==='deployed-edge/'+edge.name+'/index.ts');
  const localIndex=sourceFiles.find(f=>f.path===prefix+'index.ts');
  add(`| ${tick(edge.name)} / ${edge.version} / ${edge.verifyJwt} | ${list(edges.filter(e=>e.kind==='edge' && e.target===edge.name).map(sourceRef))} | ${list(unique(calls.filter(e=>e.kind==='rpc').map(e=>e.target)))} / ${list(unique(deployedCalls.filter(e=>e.kind==='rpc').map(e=>e.target)))} → ${list(unique(deployedCalls.filter(e=>e.kind==='table').map(e=>e.target)))} | ${tick(edge.archiveSha256)} / ${deployedIndex?tick(deployedIndex.sha256):'INDEX_UNAVAILABLE'} / ${deployedIndex && localIndex && deployedIndex.sha256===localIndex.sha256?'EXACT_INDEX_BYTES':'INDEX_BYTES_DIFFER_OR_UNAVAILABLE'} |`);
}
add('', '## Unresolved dynamic dispatch and absent-target candidates', '',
  '| Surface / source | Unresolved target expression |', '|---|---|');
for (const edge of dynamic) add(`| ${tick(edge.kind)} / ${tick(sourceRef(edge))} | ${tick(edge.expression)} |`);
if (!dynamic.length) add('| — | No unresolved expression found by this scanner; aliases/computed properties still remain outside its grammar. |');
add('', '**Literal RPCs absent from the 119-function public catalog:** '+(missingRpc.length?list(missingRpc.map(e=>`${e.target} @ ${sourceRef(e)}`)):'none in the scanner’s runtime grammar')+'.', '',
  '**Literal table targets absent from the public-relation catalog (schema/alias must be reviewed):** '+(missingTables.length?list(missingTables.map(e=>`${e.target} @ ${sourceRef(e)}`)):'none in this scanner grammar')+'.', '',
  '**No static ingress (not declared retired or zero-call):** '+list(noIngress.map(fn=>fn.name))+'.', '',
  'Retired tables are named explicitly: `widget_devices_legacy_retired`, `widget_instances_legacy_retired`. Their names are source intent only; current caller absence, retention, live dependency and restore obligations still need owner evidence. Compatibility/migration helpers, including `migrate_*` and older `purge_tasks*` variants, are not automatically classified as retired merely because no local caller was found.', '',
  '## Ledger version identity and synonymous source evidence', '',
  `${catalog.ledger.length-unmatchedLedger.length}/${catalog.ledger.length} production version strings have an exact local active-file prefix; ${unmatchedLedger.length} production versions are not represented by that exact prefix. This is a source/ledger accounting denominator, not migration replay success.`, '',
  '| Production version with no exact local prefix | Recorded name / local same-name candidates (not identity proof) | Ledger statement MD5 |', '|---|---|---|');
for (const entry of unmatchedLedger) add(`| ${tick(entry.version)} | ${tick(entry.name)} / ${list(localNameAliases(entry))} | ${tick(entry.statement_md5)} |`);
add('', '| Local active version absent from supplied production ledger | Local source |', '|---|---|');
for (const [version,file] of pendingLocal.sort()) add(`| ${tick(version)} | ${tick(file)} |`);
add('', `Installed function bodies with an exact same-name explicit active-source MD5 match: ${functionInfo.filter(fn=>sourceMatches(fn).length).length}/${functionInfo.length}. Additionally, ${functionInfo.filter(fn=>synonymousMatches(fn).length).length} preserved __unguarded helpers have exact normalized body matches to their original public function name; those file identities appear in the same ledger. All identities and file locations are in the function ledger above. Matches establish body-byte equivalence only; the same function body may appear under another migration timestamp and do not repair/explain the deployment ledger by themselves. No ledger writes were made.`, '',
  '## Findings and remaining executable verification', '',
  '1. **Known confirmed P1/P2 remain separately tracked:** S1 tombstone/FK cancellation, R1 missing deletion baseline, S3 redundant task index, replay identity and retryable command behavior, and attachment worker delivery/recovery. See the acceptance review and the task-bound forward migrations; inventory membership does not close those findings.',
  '2. **Additional concrete candidates are detailed below.** They are not closed by object counts or static membership. Distinguish exact downloaded source counterexamples from database sandbox failures and production incident observations.',
  '3. **Auth/RLS execution matrix remains open:** owner, different owner, anonymous, service, deleted owner/project, malformed input, replay identity and safe no-op branches for each externally reachable group. Catalog ACL/RLS strings are only the starting contract.',
  '4. **Maintenance completion matrix remains open:** bounded batch boundary, SKIP LOCKED concurrency, outbox lease expiry/retry/dead-letter, HTTP delivery, storage result readback and cleanup compensation. Cron schedule metadata alone cannot prove these edges.',
  '5. **Platform boundary remains explicit:** storage trigger function definitions and platform-internal FK triggers are outside the 119 public function capture; auth=0 captured user triggers is not a claim that the Auth platform has no internal behavior.',
  '6. **Source/deployment parity remains open:** exact deployed Edge bytes, dynamically patched SQL definitions, legacy ledger aliases and any runtime dynamic RPC mapping must be verified independently. This report makes no production business writes or auth.users mutation.', '',
  'Reproduce this inventory: `node scripts/audit-db-chain-inventory.cjs --root <candidate-root> --catalog <catalog-normalized-before.json> --out docs/audits/2026-12-01-database-chain-inventory.md`. The Edge manifest in the script is a frozen MCP readback from 2026-12-01; refresh it through the purpose-built MCP before using this report for a later deployment.', '');

add('## Additional concrete gaps and executable checks', '',
  '### P1 candidate: direct connection REST INSERT bypasses permanent tombstone', '',
  'Installed connections triggers are: `trg_data_safety_freeze_connections` (BEFORE INSERT/DELETE/UPDATE), `trg_prevent_connection_resurrection` (BEFORE UPDATE only, calls `prevent_soft_deleted_row_resurrection`), `trg_record_connection_tombstone` (AFTER DELETE), and `update_connections_updated_at` (BEFORE UPDATE). The installed `prevent_tombstoned_connection_writes` function has no trigger ingress. The naming collision arose in `20260515100000_sync_rpc_stale_write_protection.sql:817`: it replaces the prior BEFORE INSERT/UPDATE tombstone trigger with UPDATE-only soft-delete protection.', '',
  'The public sync RPC checks connection tombstones, but the app still has direct INSERT at `src/app/core/services/sync/connection-rest-persistence.service.ts:141`. The installed INSERT policy checks project ownership; endpoint FKs check live same-project tasks. Neither checks `connection_tombstones`. Authenticated retains INSERT on connections. This is a reachable source/catalog counterexample candidate; a synthetic SQL test is required before calling it a reproduced database failure.', '',
  'Run only in an isolated synthetic sandbox, after the schema migrations:', '',
  '```sql',
  'BEGIN;',
  "INSERT INTO auth.users(id) VALUES ('90c00300-0000-4000-8000-000000000001');",
  "SELECT set_config('request.jwt.claim.sub','90c00300-0000-4000-8000-000000000001',true);",
  "SELECT set_config('request.jwt.claims','{\"sub\":\"90c00300-0000-4000-8000-000000000001\",\"role\":\"authenticated\"}',true);",
  "INSERT INTO public.projects(id,owner_id,title) VALUES ('90c00300-0000-4000-8000-000000000100','90c00300-0000-4000-8000-000000000001','synthetic connection');",
  "INSERT INTO public.tasks(id,project_id,title,content) VALUES ('90c00300-0000-4000-8000-000000000201','90c00300-0000-4000-8000-000000000100','source','source body'),('90c00300-0000-4000-8000-000000000202','90c00300-0000-4000-8000-000000000100','target','target body');",
  'SET LOCAL ROLE authenticated;',
  "INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES ('90c00300-0000-4000-8000-000000000300','90c00300-0000-4000-8000-000000000100','90c00300-0000-4000-8000-000000000201','90c00300-0000-4000-8000-000000000202');",
  "DELETE FROM public.connections WHERE id='90c00300-0000-4000-8000-000000000300';",
  "INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES ('90c00300-0000-4000-8000-000000000300','90c00300-0000-4000-8000-000000000100','90c00300-0000-4000-8000-000000000201','90c00300-0000-4000-8000-000000000202');",
  "SELECT c.id AS resurrected_connection FROM public.connections c JOIN public.connection_tombstones t ON t.connection_id=c.id WHERE c.id='90c00300-0000-4000-8000-000000000300';",
  'ROLLBACK;', '```', '',
  'Expected safety result is zero resurrected rows. Root owns sandbox execution and any decision to forward-repair the separate tombstone trigger. No production DML was used.', '',
  '### P2 confirmed deployed dependency dead-end: backup metadata tables absent', '',
  'All four backup Edge names remain deployed ACTIVE, but the 41-table production catalog contains neither `backup_metadata` nor `backup_restore_history`. The exact downloaded indexes use these absent tables: backup-full first metadata insert at line 172; backup-incremental metadata paths at lines 201/295; backup-cleanup scan at line 140; backup-restore list at line 190, preview at line 239, restore at line 295. Valid calls reaching these seams cannot satisfy the deployed contract without those tables. No current candidate application caller was found for the backup Edge names; whether the endpoints are intentionally retired must be decided by the owner, not inferred from missing schema.', '',
  'Read-only reproduction: `SELECT to_regclass(\'public.backup_metadata\'), to_regclass(\'public.backup_restore_history\');` followed by the guarded metadata lookup in a sandbox. This proves the catalog dependency gap; no actual production restore, backup creation or deletion was invoked.', '',
  '### P1 latent owner boundary in deployed backup-restore; blocked by current missing schema', '',
  'Downloaded backup-restore v10 index lines 117-150 only check a Bearer prefix, construct the service-role client and use body.userId. The list filter is built from that body userId; preview/restore compare backup ownership to the same caller-supplied value. There is no auth.getUser/JWT-sub/operator binding in the index. Gateway verify_jwt=true does not implement that owner comparison. Restoring the missing backup tables without fixing this boundary would activate a cross-owner path.', '',
  'The read-only script `--synthetic` evaluates the exact downloaded handler with fake service DB and no network. The counterexample returns HTTP 200 and records `user_id.is.null,user_id.eq.<claimed-victim>` from a different synthetic caller string. This is source-handler evidence with a gateway-valid-caller prerequisite; it is not a production exploit or user-data observation. The present missing-table dead-end prevents claiming current successful production access. Treat schema restoration as HOLD until identity binding and full restore safety are independently tested.', '',
  '### P2 confirmed deployed transcription quota drift', '',
  'Downloaded transcribe v9 index line 65 sets DAILY_QUOTA_PER_USER=999999, while the repository hard baseline is 50. Its count-then-provider-then-async-insert sequence (lines 134-151 and 260-270) does not invoke installed `consume_transcription_quota` / `release_transcription_quota`. It proceeds when the count query fails. Candidate source invokes the atomic consume/release helpers, so this is a deployed-index drift and reservation race gap, not a missing DB helper.', '',
  'The script `--synthetic` uses the exact deployed AST to assert deployed limit 999999, local hard baseline 50 and no atomic consume RPC. The source contract counterexample passes. No external transcription request, quota row write or billable provider call was made. Runtime concurrency and provider-refund behavior remain untested.', '',
  '### Candidate-only dependency gate: widget notify bounded fanout RPC', '',
  'Candidate `supabase/functions/widget-notify/index.ts:493` calls missing `list_widget_notify_devices`; its migration is `20260716001000_widget_notify_bounded_fanout_rpc.sql`. Deployed widget-notify v22 index does direct device/instance table queries and does not call that RPC. Therefore the current installed Edge is not proven broken by this missing function. Before publishing candidate widget-notify, install/read back/test its exact helper and permission contract or keep publication on HOLD.', '',
  'No installed public function, deployed-index literal table edge, or candidate runtime literal table edge references `project_members`; production intentionally uses owner-only project helpers. Init/types alone are not active ingress. The absent compatibility table is a fresh-init/catalog difference and future caller gate, not a demonstrated current business failure.', '',
  '### Reproduction command and scope', '',
  '`node scripts/audit-db-chain-inventory.cjs --root <candidate-root> --catalog <catalog.json> --edge-root <downloaded-functions> --out docs/audits/2026-12-01-database-chain-inventory.md --synthetic` performs source/catalog reads plus two in-memory synthetic counterexamples only. It opens no network connection, runs no Docker process and writes only this report. Root owns the real connection/FK/RPC access-matrix SQL replay. The companion `supabase/tests/database/database-chain-access-matrix.sql` enumerates 24 read cases (20 functions plus 4 deleted-project variants), 11 write RPCs with six identity scenarios (project-less variants explicitly NOT_APPLICABLE), and all 41 tables with three roles. It has not been run by this worker. No PASS can be inferred from file existence or these scenario counts.', '');

const report=lines.join('\n');
if (output) {
  const destination=path.resolve(root,output);
  if (destination!==path.resolve(root,'docs/audits/2026-12-01-database-chain-inventory.md')) throw new Error('out must be the task-owned inventory report');
  fs.mkdirSync(path.dirname(destination),{recursive:true});
  fs.writeFileSync(destination,report,'utf8');
} else process.stdout.write(report);
const inventorySummary={catalogSha256:sha(catalogBytes),functions:functions.length,tables:catalog.tables.filter(t=>t.kind==='r').length,views:catalog.views.length,triggers:triggers.length,policies:policies.length,cron:cron.length,edges:edgeSnapshot.length,runtimeFiles:sourceFiles.length-deployedIndexes.length,deployedIndexes:deployedIndexes.length,literalRpcCalls:edges.filter(e=>e.kind==='rpc').length,dynamicDispatch:dynamic.length,missingRpc:missingRpc.map(e=>({name:e.target,file:e.file,line:e.line,surface:e.surface})),noIngress:noIngress.map(f=>f.name),unmatchedLedger:unmatchedLedger.length,pendingLocal:pendingLocal.length,bodyMatches:functionInfo.filter(fn=>sourceMatches(fn).length).length,missingTables:missingTables.map(e=>({name:e.target,file:e.file,line:e.line,surface:e.surface})),reportSha256:sha(report)};
if (syntheticChecks.length) Promise.all(syntheticChecks).then(results=>console.log(JSON.stringify({...inventorySummary,syntheticChecks:results}))).catch(error=>{console.error(error.message);process.exitCode=1;});
else console.log(JSON.stringify(inventorySummary));
