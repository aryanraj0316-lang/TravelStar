import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '@/components/ui';
import { apiService } from '@/services/api';
import type { IncomingGuideBooking } from '@/types/api';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { formatINR } from '@/lib/money';

/** Keep earlier service requests manageable without offering new package sales. */
export function PreviousGuideBookings() {
  const [rows, setRows] = useState<IncomingGuideBooking[]>([]),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirm = useConfirm();
  const load = async () => {
    try {
      setRows((await apiService.getIncomingGuideBookings()) ?? []);
      setError('');
    } catch (e) {
      setError(errorToastMessage(e, 'Could not load earlier bookings.'));
    }
  };
  useEffect(() => {
    let active = true;
    void apiService
      .getIncomingGuideBookings()
      .then((data) => {
        if (active) setRows(data ?? []);
      })
      .catch((e) => {
        if (active) setError(errorToastMessage(e, 'Could not load earlier bookings.'));
      });
    return () => {
      active = false;
    };
  }, []);
  const decide = async (row: IncomingGuideBooking, status: 'CONFIRMED' | 'CANCELLED' | 'COMPLETED') => {
    if (
      !(await confirm({
        title: 'Update this earlier booking?',
        message: `${row.travellerName} · ${formatINR(row.amount)}\nNew status: ${status}. This does not collect or transfer money.`,
        confirmLabel: 'Confirm update',
      }))
    )
      return;
    setBusy(true);
    try {
      await apiService.updateGuideBookingStatus(row.id, status);
      await load();
    } catch (e) {
      toast(errorToastMessage(e, 'Could not update this booking.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  if (!rows.length && !error) return null;
  return (
    <View style={{ backgroundColor: '#fff', padding: 18, borderRadius: 14, gap: 12 }}>
      <Text style={{ fontWeight: '700', fontSize: 16 }}>Earlier service bookings</Text>
      <Text>Existing records are retained. New guide work comes through organizer proposals.</Text>
      {error ? (
        <>
          <Text>{error}</Text>
          <Button label="Retry earlier bookings" onPress={() => void load()} />
        </>
      ) : null}
      {rows.map((row) => (
        <View key={row.id} style={{ paddingVertical: 12, gap: 8 }}>
          <Text>
            {row.travellerName} · {new Date(row.travelDate).toLocaleDateString('en-IN')} · {formatINR(row.amount)} ·{' '}
            {row.status}
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {row.status === 'PENDING' ? (
              <Button label="Confirm earlier booking" disabled={busy} onPress={() => void decide(row, 'CONFIRMED')} />
            ) : null}
            {row.status === 'PENDING' || row.status === 'CONFIRMED' ? (
              <Button label="Cancel earlier booking" disabled={busy} onPress={() => void decide(row, 'CANCELLED')} />
            ) : null}
            {row.status === 'CONFIRMED' ? (
              <Button
                label="Mark earlier booking completed"
                disabled={busy}
                onPress={() => void decide(row, 'COMPLETED')}
              />
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
}
