// Decisions (phone): site custody, quality, safety, leave & site requests, plant hire, subcontract amendments and
// estimates waiting for you. Also shown as a tab of Approvals for office and management roles.
import React from 'react';
import { Stack } from 'expo-router';
import { DecideList } from '../../components/DecideList';
import { dct } from '../../lib/decide-i18n';
import { useLocale } from '../../lib/i18n';
import { Screen } from '../../components/ui';

export default function Decisions() {
  useLocale();
  return (
    <Screen scroll={false} padded={false}>
      <Stack.Screen options={{ title: dct('dc.title') }} />
      <DecideList />
    </Screen>
  );
}
