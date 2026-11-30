import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = path.join(root, 'src/services/attachment-storage-path.helpers.ts');
const source = fs.readFileSync(file, 'utf8');
const code = transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' }).code;
const { buildAttachmentStoragePath } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const identity = { userId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222', taskId: '33333333-3333-4333-8333-333333333333', attachmentId: '44444444-4444-4444-8444-444444444444' };
const trimCodePoints = [0x9,0xa,0xb,0xc,0xd,0x20,0xa0,0x1680,...Array.from({length:11},(_,i)=>0x2000+i),0x2028,0x2029,0x202f,0x205f,0x3000,0xfeff];
const names = [
  ['plain', 'report.pdf'], ['backslash', 'report.p'+String.fromCharCode(92)+'df'], ['slash', 'report.p/df'], ['reserved', 'report.a?png'], ['controls', 'report.p'+String.fromCharCode(1,7,31)+'df'], ['no-extension','README'], ['empty-extension','report.'], ['dotfile','.env'], ['embedded-space','report.p df'], ['all-invalid','report.???'],
  ...trimCodePoints.flatMap(cp=>[['trim-'+cp.toString(16), 'report.'+String.fromCodePoint(cp)+'pdf'+String.fromCodePoint(cp)], ['middle-'+cp.toString(16),'report.p'+String.fromCodePoint(cp)+'df']]),
];
const fixtures=names.map(([label,name])=>{try{return {label,name,path:buildAttachmentStoragePath({...identity,fileName:name})}}catch{return {label,name,rejected:true}}});
console.log(JSON.stringify({sourceSha256:crypto.createHash('sha256').update(source).digest('hex'),trimCodePoints,identity,fixtures}));