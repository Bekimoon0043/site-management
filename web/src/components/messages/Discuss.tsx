// "Discuss" hook for any record page: opens (or creates) the conversation linked to (entity_type, entity_id) and
// navigates to it. The database decides who can read the discussion — everyone who can open the record.
//
//   <DiscussButton entityType="rfi" entityId={row.id} />
//   const discuss = useDiscuss(); await discuss('design_document', doc.id);
//   const share = useShareInChat(); share({ entity_type: 'snag', entity_id: id });   // pre-links the record in the composer
//
// Supported entity types: see app.msg_record_table (project_document, rfi, submittal, snag, inspection, meeting, risk,
// material_request, purchase_order, variation, form_submission) and design_document (app.design_can_view /
// app.design_document_visible when the design module is installed).
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MessagesSquare } from 'lucide-react';
import { useProjectId } from '../../lib/auth';
import type { MessageLink } from '../../lib/contract-messages';
import { toast } from '../toast';
import { msgRpc } from './data';

import { L } from '../../lib/i18n';
/** Opens or creates the record's discussion; resolves to the conversation id. */
export async function openDiscussion(projectId: string, entityType: string, entityId: string): Promise<string> {
  const r = await msgRpc<'msg_open_record', { id: string }>('msg_open_record', { project_id: projectId, entity_type: entityType, entity_id: entityId });
  return r.id;
}

export function useDiscuss() {
  const nav = useNavigate();
  const projectId = useProjectId();
  return async (entityType: string, entityId: string) => {
    try {
      const id = await openDiscussion(projectId, entityType, entityId);
      nav(`/messages?c=${id}`);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
}

/** Go to Messages with this record attached to the next message (the reader's access decides what they see). */
export function useShareInChat() {
  const nav = useNavigate();
  return (link: MessageLink, conversationId?: string) =>
    nav(`/messages?${conversationId ? `c=${conversationId}&` : ''}share=${link.entity_type}:${link.entity_id}`);
}

export function DiscussButton({ entityType, entityId, label = 'Discuss', small = true }: { entityType: string; entityId: string; label?: string; small?: boolean }) {
  const discuss = useDiscuss();
  const [busy, setBusy] = useState(false);
  return (
    <button className={small ? 'small' : undefined} disabled={busy} title={L("Open the discussion for this record")}
      onClick={async () => { setBusy(true); try { await discuss(entityType, entityId); } finally { setBusy(false); } }}>
      <MessagesSquare size={14} aria-hidden />{label}
    </button>
  );
}
