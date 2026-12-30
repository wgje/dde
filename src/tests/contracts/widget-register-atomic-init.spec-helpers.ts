import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
const reviewed = {
  owner: ['20261213020000_widget_register_owner_history_generation.sql', '35b6179a9c1a4d8d13e5046fecfdbf8cf54f4909608350b256688cef38902458'],
  release: ['20261213010000_attachment_restore_hold_release.sql', 'd4e0119981a2310a490bdf5b9793ddbb526be5386ffedcc27a9d44740e9f6edf'],
  rotate: ['20261213030000_widget_rotate_receipts.sql', '3481011f15387f568c9fc67b09cb2c9cfdacd4bee9c3123457782190c9c637a2'],
  summary: ['20261213040000_widget_summary_dock_completion_filter.sql', '5b1f890859971b6893e59526be9d03b4875b6aa5a442d9721720282688e4e30d'],
  ticket: ['20261213050000_widget_bootstrap_tickets.sql', '2bbaaa01d17c00f8d2018756c8110a920fb6d2974c4f43166d57d9e62561ec68'],
  finalize: ['20261216010000_widget_summary_binding_finalize.sql', '40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607'],
  blackBoxUpdatedAtInvariant: ['20261225130000_black_box_updated_at_write_invariant.sql', '936557910a9e250dfe6cb53e98fcabf0d9fab1b7fa95a42b4dce94175256389a'],
  pushTokenCleanupFence: ['20261225140000_widget_push_token_cleanup_fence.sql', '21883aeb28968b7d880d07d7fbdac582e178f9b55ee458fbf458ec54071dabbb'],
  offlineCommandRevision: ['20261225170000_widget_focus_offline_command_revision.sql', 'd219dfe3038f4fcf225d3fe4e05ddcaf306918197d4518fa1205bfc7a324c68f'],
  dependencyRetry: ['20261225180000_widget_focus_dependency_retry.sql', '4a39d23beab5884dd1e89bea1f905bdcdb85c984e86300655859726e29b327b6'],
  blackBoxOwnerRevisionDelta: ['20261225190000_black_box_owner_revision_delta.sql', '8b131e091ead17040a7c33ad15bef5be8b1f52f6978bfa947ca7c1f62db27288'],
  bootstrapReceiptRetention: ['20261226094500_widget_bootstrap_receipt_retention_schedule.sql', 'e24ffc5368513a2c1352c9a8e1b2e51b7e6d08f9809234467221acd083cf8e9d'],
  pushTokenAtomicFinalize: ['20261227010000_widget_summary_push_token_atomic_finalize.sql', '7ba25c32ad9ba7e60873099b1973924dee186858899665692c0b47d1371e461c'],
  uninstallActivationFence: ['20261228020000_widget_uninstall_activation_fence.sql', 'e2b35f47468ab65addb792a095afd95275d0f446be6522550073585b696ed4b5'],
  gateActionInstallationFence: ['20261228030000_widget_gate_action_installation_fence.sql', 'b93bf2ebad013f24afd79bedd5e395313d6458ec8a4339b3519f7287d7196144'],
  focusActionInstallationFence: ['20261228040000_widget_focus_action_installation_fence.sql', 'b40e478654601d8ce184349bd447e43fb4ed6e0f4c7b2ad7c3df231dc312690c'],
  focusNotifyExpectedMinutes: ['20261228050000_widget_focus_notify_expected_minutes.sql', 'ac50a665c3d204a30de16ba5e47b98054ef11a0090e5c3d986843dcd14c94e9b'],
  widgetNotifyDeliveryReceipt: ['20261228055000_widget_notify_delivery_receipt.sql', '5dc37e0932a64828151ea645a6a51fcc290147a1c58afe9057c3731136a9a5bf'],
  widgetNotifyDurableOutbox: ['20261228060000_widget_notify_durable_outbox.sql', '67d5d4f9069558da6c5c93e39f927443570991b7bbb53ab0b83ee2a4fd34a160'],
  orderedLifecycle: ['20261229010000_sync_task_projection_ordered_shadow_history.sql', '030f8ffc06943d8cb5359b9ac653097264c3fb6eec3691adfd62224efb0b983b'],
  widgetNotifySemanticDedupe: ['20261229020000_widget_notify_semantic_dedupe.sql', '5ae1a8d1a7d3457b045f3d12a3d096af82aece8fcbb3bf568f89dcaff907ce7f'],
  focusActionReceiptAtomicity: ['archive/remote-ledger-widget-focus-20261225/20261217132257_widget_focus_action_receipt_atomicity.sql', '54deb39740714d0dd0ca71a9b6b9e5ec30ff20d811d3af05340eb3e13792452d'],
  focusActionTransactionBoundary: ['archive/remote-ledger-widget-focus-20261225/20261218063352_20261217150000_widget_focus_action_transaction_boundary.sql', '1f69c6ec0f8bfc9126241d4921e5e2ff96dc1c8f07bf58e377686c79342904d3'],
  focusActionTaskActionability: ['archive/remote-ledger-widget-focus-20261225/20261218063354_20261218120000_widget_focus_action_task_actionability.sql', 'e2fae0619f9ff7f68cd851b9548bca28f0b7e1e12d93b7e97dc5257020761115'],
  focusActionWaitExpectedMinutes: ['archive/remote-ledger-widget-focus-20261225/20261220024859_widget_focus_action_wait_expected_minutes.sql', '49c81cb72f4127454431da971f2ced646ef07bc27e699b3dc9dbe5360c3a6f10'],
  focusSessionLifecycleSelection: ['20261220131257_widget_focus_session_lifecycle_selection.sql', 'bc9b3e076e939c28e2d326fbb7598301ecb2fc43536ab04b9e5377dc5018abcd'],
  widgetActionCanonicalAck: ['archive/remote-ledger-widget-focus-20261225/20261222192232_widget_action_canonical_ack.sql', 'e6e8a5235440f93519ae6a7541d6ae58a630bac84520edc7d22ccf761766ec76'],
  focusActionSessionIdentityFence: ['archive/remote-ledger-widget-focus-20261225/20261222234440_widget_focus_action_session_identity_fence.sql', 'a36a5f73c68d8755727097d86d6543dea48ec124e0f43c4184b1c81a159337d6'],
  focusReceiptScopeProof: ['archive/remote-ledger-widget-focus-20261225/20261225084200_widget_focus_receipt_scope_proof.sql', '82d050fdebf9890e7cf8c0e74c8ff9fa0d49c53e94a52bbaf0d75bceb828b257'],
  blackBoxCanonicalAck: ['20261225110000_widget_black_box_canonical_ack.sql', 'ce0846cf22ef95ceefb16fd7e258249b8d1b2e9d283928b5d7bba6184da0a60f'],
} as const;
function block(key: keyof typeof reviewed, trimTrailingNewline = false): string {
  const [sourcePath, hash] = reviewed[key];
  const sourceName = basename(sourcePath);
  const source = fs.readFileSync('supabase/migrations/' + sourcePath, 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== hash) throw new Error('Reviewed migration hash drift: ' + sourceName);
  const body = trimTrailingNewline ? source.replace(/(?:\r?\n)+$/, '') : source;
  return '-- BEGIN ' + sourceName + '\n' + body + '\n-- END ' + sourceName;
}
export const reviewedOwnerHistoryGenerationFinalBlock = (): string => block('owner');
export const reviewedAttachmentReleaseFinalBlock = (): string => block('release');

export function stripReviewedMainAppendices(init: string): string {
  const suffix = reviewedOwnerHistoryGenerationFinalBlock() + '\n\n' + reviewedAttachmentReleaseFinalBlock() + '\n\n' + block('rotate') + '\n\n' + block('summary') + '\n\n' + block('ticket') + '\n\n' + block('finalize', true);
  const postReleaseBlocks = [
    block('focusActionReceiptAtomicity', true),
    block('focusActionTransactionBoundary', true),
    block('focusActionTaskActionability', true),
    block('focusActionWaitExpectedMinutes', true),
    block('focusSessionLifecycleSelection', true),
    block('widgetActionCanonicalAck', true),
    block('focusActionSessionIdentityFence', true),
    block('focusReceiptScopeProof', true),
    block('blackBoxCanonicalAck', true),
    block('blackBoxUpdatedAtInvariant', true),
    block('pushTokenCleanupFence', true),
    block('offlineCommandRevision', true),
    block('dependencyRetry', true),
    block('blackBoxOwnerRevisionDelta', true),
    block('bootstrapReceiptRetention', true),
    block('pushTokenAtomicFinalize', true),
    block('uninstallActivationFence', true),
    block('gateActionInstallationFence', true),
    block('focusActionInstallationFence', true),
    block('focusNotifyExpectedMinutes', true),
    block('widgetNotifyDeliveryReceipt', true),
    block('widgetNotifyDurableOutbox', true),
    block('orderedLifecycle', true),
    block('widgetNotifySemanticDedupe', true),
  ];
  let withoutPostRelease = init;
  for (const reviewedBlock of [...postReleaseBlocks].reverse()) {
    const start = withoutPostRelease.lastIndexOf(reviewedBlock);
    if (start < 0 || start !== withoutPostRelease.indexOf(reviewedBlock)
      || withoutPostRelease.slice(start + reviewedBlock.length).trim().length > 0) {
      throw new Error('Unexpected reviewed main appendix bytes/order');
    }
    withoutPostRelease = withoutPostRelease.slice(0, start).trimEnd();
  }
  if (!withoutPostRelease.endsWith(suffix)) throw new Error('Unexpected reviewed main appendix bytes/order');
  const reviewedBlockNames = Object.values(reviewed).map(([sourcePath]) => basename(sourcePath));
  for (const name of reviewedBlockNames) {
    const marker = '-- BEGIN ' + name + '\n';
    if (init.split(marker).length !== 2) throw new Error('Duplicate reviewed main appendix');
  }
  let prefix = withoutPostRelease.slice(0, -suffix.length);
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