// Site safety walk (offline): tap OK / Issue / N/A per checklist item; each issue opens a corrective action on sync.
import React, { useState } from 'react';
import { View } from 'react-native';
import { Stack, router } from 'expo-router';
import { useSession } from '../../lib/app';
import { enqueue, uuid } from '../../lib/sync';
import { today } from '../../lib/format';
import { WALK_CHECKLIST, type WalkItem, type WalkResult } from '../../lib/contract-safety';
import { space } from '../../theme';
import {
  ActionBar, Card, Field, Screen, Segmented, Text, haptic, showError, toast, useForm, useUnsavedGuard,
} from '../../components/ui';

export default function SafetyWalk() {
  const { project } = useSession();
  const form = useForm();
  const [id] = useState(uuid);
  const [area, setArea] = useState('');
  const [items, setItems] = useState<WalkItem[]>(() => WALK_CHECKLIST.map((text) => ({ text, result: 'ok' as WalkResult })));
  const [touched, setTouched] = useState(false);
  const disable = useUnsavedGuard(touched, { what: 'safety walk' });
  const issues = items.filter((i) => i.result === 'issue').length;
  const set = (k: number, patch: Partial<WalkItem>) => { setTouched(true); setItems(items.map((x, i) => (i === k ? { ...x, ...patch } : x))); };

  const save = () => {
    try {
      enqueue('save_safety_walk', { id, project_id: project.id, walk_date: today(), area: area.trim() || undefined, items },
        { entityType: 'safety_walk', entityId: id, label: 'Safety walk recorded' });
      haptic('confirm'); toast.success(issues ? `Saved · ${issues} corrective action(s) will open` : 'Safety walk saved');
      disable(); router.back();
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} footer={<ActionBar summary={`${issues} issue${issues === 1 ? '' : 's'}`} primary={{ title: 'Save walk', onPress: save }} />}>
      <Stack.Screen options={{ title: 'Safety walk' }} />
      <Card>
        <Field label="Area" optional value={area} onChangeText={setArea} placeholder="Block A, levels 1–4" />
      </Card>
      <Card>
        {items.map((it, k) => (
          <View key={it.text} style={{ paddingVertical: space[2], gap: space[2] }}>
            <Text variant="body">{it.text}</Text>
            <Segmented<WalkResult> value={it.result} onChange={(r) => set(k, { result: r })}
              options={[{ value: 'ok', label: 'OK' }, { value: 'issue', label: 'Issue' }, { value: 'na', label: 'N/A' }]} />
            {it.result === 'issue' ? <Field label="What is wrong and where" value={it.note ?? ''} onChangeText={(v) => set(k, { note: v })} /> : null}
          </View>
        ))}
      </Card>
    </Screen>
  );
}
