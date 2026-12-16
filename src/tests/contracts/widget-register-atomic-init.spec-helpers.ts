import fs from 'node:fs';
import { createHash } from 'node:crypto';
const reviewed = {
  owner: ['20261213020000_widget_register_owner_history_generation.sql', '35b6179a9c1a4d8d13e5046fecfdbf8cf54f4909608350b256688cef38902458'],
  release: ['20261213010000_attachment_restore_hold_release.sql', 'd4e0119981a2310a490bdf5b9793ddbb526be5386ffedcc27a9d44740e9f6edf'],
  rotate: ['20261213030000_widget_rotate_receipts.sql', '3481011f15387f568c9fc67b09cb2c9cfdacd4bee9c3123457782190c9c637a2'],
  summary: ['20261213040000_widget_summary_dock_completion_filter.sql', '5b1f890859971b6893e59526be9d03b4875b6aa5a442d9721720282688e4e30d'],
  ticket: ['20261213050000_widget_bootstrap_tickets.sql', '2bbaaa01d17c00f8d2018756c8110a920fb6d2974c4f43166d57d9e62561ec68'],
  finalize: ['20261216010000_widget_summary_binding_finalize.sql', '40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607'],
} as const;
function block(key: keyof typeof reviewed, trimTrailingNewline = false): string {
  const [name, hash] = reviewed[key];
  const source = fs.readFileSync('supabase/migrations/' + name, 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== hash) throw new Error('Reviewed migration hash drift: ' + name);
  const body = trimTrailingNewline ? source.replace(/\n$/, '') : source;
  return '-- BEGIN ' + name + '\n' + body + '\n-- END ' + name;
}
export const reviewedOwnerHistoryGenerationFinalBlock = (): string => block('owner');
export const reviewedAttachmentReleaseFinalBlock = (): string => block('release');

export function stripReviewedMainAppendices(init: string): string {
  const suffix = reviewedOwnerHistoryGenerationFinalBlock() + '\n\n' + reviewedAttachmentReleaseFinalBlock() + '\n\n' + block('rotate') + '\n\n' + block('summary') + '\n\n' + block('ticket') + '\n\n' + block('finalize', true) + '\n';
  if (!init.endsWith(suffix)) throw new Error('Unexpected reviewed main appendix bytes/order');
  for (const marker of ['-- BEGIN 20261213020000_widget_register_owner_history_generation.sql\n', '-- BEGIN 20261213010000_attachment_restore_hold_release.sql\n', '-- BEGIN 20261213030000_widget_rotate_receipts.sql\n', '-- BEGIN 20261213040000_widget_summary_dock_completion_filter.sql\n', '-- BEGIN 20261213050000_widget_bootstrap_tickets.sql\n', '-- BEGIN 20261216010000_widget_summary_binding_finalize.sql\n']) {
    if (init.split(marker).length !== 2) throw new Error('Duplicate reviewed main appendix');
  }
  let prefix = init.slice(0, -suffix.length);
  const segments = [["20261210100000_external_source_links_lowercase_constraint_repair.sql", "20261211010000_connection_relation_kind.sql", "8a97e04ea76852de1e2995ccbdded5161628a34a155f377e81911a39ee977c04"], ["20261211160000_task_structure_lifecycle_claims.sql", "20261212180000_claimed_task_upsert_update_path.sql", "00277ae2dd6d7ef449c1222e73c848fcac9e15deee13d48b39b0092a1f96e156"]] as const;
  for (const [first, last, hash] of segments) {
    const start = prefix.indexOf('BEGIN;\n-- Source migration ' + first);
    const end = prefix.indexOf('-- Source migration ' + last, start);
    if (start < 0 || end <= start) throw new Error('Missing reviewed init transaction');
    const segment = prefix.slice(start, end);
    if (createHash('sha256').update(segment).digest('hex') !== hash) throw new Error('Reviewed init transaction drift');
    prefix = prefix.slice(0, start) + segment.replace(/^BEGIN;\n/, '').replace(/COMMIT;\n\n$/, '') + prefix.slice(end);
  }
  return prefix;
}
