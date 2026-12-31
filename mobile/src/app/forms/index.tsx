// Site forms hub: published forms to fill (offline), returned forms to correct, my recent entries.
import React from 'react';
import { Stack, router, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { fmtDateTime } from '../../lib/format';
import { tx } from '../../lib/i18n';
import { fmt } from '../../lib/forms-i18n';
import type { FormSubmission, FormTemplate } from '../../lib/contract-forms';
import { space } from '../../theme';
import { Banner, Card, EmptyState, ListRow, Screen, Section } from '../../components/ui';

const TONE = { recorded: 'success', submitted: 'warning', approved: 'success', returned: 'danger' } as const;

export default function FormsHub() {
  const { project, profile } = useSession();
  const d = useData(() => {
    const templates = list<FormTemplate>('form_templates').filter((t) => t.status === 'published' && (t.project_id == null || t.project_id === project.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    const mine = list<FormSubmission>('form_submissions', { project: project.id }).filter((s) => s.submitted_by === profile.id)
      .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at));
    return { templates, mine, returned: mine.filter((s) => s.status === 'returned') };
  }, [project.id, profile.id]);
  const name = (id: string) => d.templates.find((t) => t.id === id)?.name ?? list<FormTemplate>('form_templates').find((t) => t.id === id)?.name ?? '';
  const cats = [...new Set(d.templates.map((t) => t.category))];
  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: fmt('forms.title') }} />
      {d.returned.length ? (
        <Banner tone="danger" title={fmt('forms.returned')} text={d.returned.map((s) => `${s.number} · ${name(s.template_id)}`).join('\n')}
          actions={[{ label: d.returned[0].number, onPress: () => router.push(`/forms/fill?template=${d.returned[0].template_id}&id=${d.returned[0].id}` as Href) }]} />
      ) : null}
      {d.templates.length ? cats.map((c) => (
        <Section key={c} title={tx(`forms.cat.${c}`, c)}>
          <Card flush>
            {d.templates.filter((t) => t.category === c).map((t) => (
              <ListRow key={t.id} id={t.id} title={t.name} subtitle={t.description ?? t.code} icon="clipboard-check-outline"
                chip={t.needs_approval ? { label: fmt('forms.needs_approval'), tone: 'info' } : null} chevron
                onPress={() => router.push(`/forms/fill?template=${t.id}` as Href)} />
            ))}
          </Card>
        </Section>
      )) : <EmptyState icon="clipboard-text-outline" title={fmt('forms.none')} body={fmt('forms.none.body')} />}
      <Section title={fmt('forms.mine')}>
        {d.mine.length ? (
          <Card flush>
            {d.mine.slice(0, 15).map((s) => (
              <ListRow key={s.id} id={s.id} title={name(s.template_id)} subtitle={`${s.number} · ${fmtDateTime(s.submitted_at)}`} meta={s.location_text}
                icon="clipboard-text-outline" iconTone={s.has_failures ? 'danger' : 'neutral'}
                chip={{ label: tx(`forms.status.${s.status}`, s.status), tone: TONE[s.status] }} sync={s._pending ? 'pending' : null}
                chevron={s.status === 'returned'} onPress={s.status === 'returned' ? () => router.push(`/forms/fill?template=${s.template_id}&id=${s.id}` as Href) : undefined} />
            ))}
          </Card>
        ) : <EmptyState compact icon="clipboard-text-outline" title={fmt('forms.none.mine')} />}
      </Section>
    </Screen>
  );
}
