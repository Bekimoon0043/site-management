// Design: register of the folders opened to me and the reviews waiting for my outcome (synced; see components/DesignHome).
import React from 'react';
import { Stack } from 'expo-router';
import { DesignHome } from '../../components/DesignHome';
import { dt } from '../../lib/design-i18n';
import { useLocale } from '../../lib/i18n';

export default function DesignScreen() {
  useLocale();
  return (
    <>
      <Stack.Screen options={{ title: dt('dz.title') }} />
      <DesignHome />
    </>
  );
}
