import type { AdminNotificationTarget } from '@/types/api';
import { formatINR } from '@/lib/money';
import React, { useEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Bell from 'lucide-react-native/icons/bell';
import { Button, ScreenEmpty, ScreenError, ScreenLoading } from '@/components/ui';
import { apiService } from '@/services/api';
import { errorToastMessage, toast } from '@/lib/feedback';

export function useAdminNotifications(token: string) {
  return useInfiniteQuery({
    queryKey: ['admin-notifications'],
    queryFn: ({ pageParam }) => apiService.getAdminNotifications(token, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
    refetchInterval: 8_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
  });
}
export function AdminNotifications({
  token,
  inbox,
  reviewRecord,
}: {
  token: string;
  inbox: ReturnType<typeof useAdminNotifications>;
  reviewRecord: (target: AdminNotificationTarget) => void;
}) {
  const [open, setOpen] = useState(false),
    client = useQueryClient();
  const rows = inbox.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    count = inbox.data?.pages[0]?.count ?? 0;
  const attention = inbox.data?.pages[0]?.attention;
  const pending = attention?.total ?? 0;
  const latest = useRef<{ time: number; ids: Set<string> } | null>(null);
  useEffect(() => {
    const page = inbox.data?.pages[0];
    if (!page) return;
    const time = Math.max(0, ...page.items.map((row) => Date.parse(row.createdAt)));
    if (latest.current) {
      const fresh = page.items.filter(
        (row) => !row.readAt && Date.parse(row.createdAt) >= latest.current!.time && !latest.current!.ids.has(row.id),
      );
      if (fresh.length) toast(fresh.length === 1 ? fresh[0]!.title : fresh.length + ' new admin alerts', 'info');
    }
    latest.current = { time: Math.max(time, latest.current?.time ?? 0), ids: new Set(page.items.map((row) => row.id)) };
  }, [inbox.data]);
  const markRead = useMutation({
    mutationFn: async (ids: string[]) => {
      for (let offset = 0; offset < ids.length; offset += 50)
        await apiService.markAdminNotificationsRead(token, ids.slice(offset, offset + 50));
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['admin-notifications'] }),
        client.invalidateQueries({ queryKey: ['admin-unread-payments'] }),
        client.invalidateQueries({ queryKey: ['payment-admin'] }),
      ]);
    },
    onError: (e) => toast(errorToastMessage(e, 'Could not mark these notifications as read.'), 'error'),
  });
  const openRecord = async (target: AdminNotificationTarget, noticeId: string, unread: boolean) => {
    if (unread) {
      try {
        await markRead.mutateAsync([noticeId]);
      } catch {
        return;
      }
    }
    setOpen(false);
    reviewRecord(target);
  };
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Admin notifications, ${count} unread, ${pending} needing action`}
        onPress={() => setOpen(true)}
        style={s.trigger}
      >
        <Bell size={18} color="#1e3a8a" />
        <Text style={s.heading}>Notifications</Text>
        {inbox.isError ? <Text style={s.pending}>Unavailable</Text> : null}
        {count || pending ? (
          <Text accessibilityLiveRegion="polite" style={s.badge}>
            {count ? (count > 99 ? '99+' : count) : pending + ' to do'}
          </Text>
        ) : null}
      </Pressable>
      <Modal visible={open} transparent animationType="none" onRequestClose={() => setOpen(false)}>
        <View style={s.backdrop}>
          <View style={s.panel}>
            <View style={s.header}>
              <View style={{ flex: 1 }}>
                <Text style={s.title}>Admin notifications</Text>
                <Text style={s.body}>
                  Guide reviews, payments, refunds and safety reports. Updates automatically every 8 seconds.
                </Text>
              </View>
              <Button label="Close" onPress={() => setOpen(false)} />
            </View>
            {pending ? (
              <View style={s.attention}>
                <Text style={s.heading}>Needs attention</Text>
                <Text style={s.body}>Reading an alert does not complete its pending review or payout.</Text>
                <View style={s.actions}>
                  {attention?.guides ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      label={attention.guides + ' guide review(s)'}
                      onPress={() => {
                        setOpen(false);
                        reviewRecord({ entityType: 'GUIDE', entityId: null, targetUserId: null });
                      }}
                    />
                  ) : null}
                  {attention?.payouts ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      label={attention.payouts + ' payout(s) due'}
                      onPress={() => {
                        setOpen(false);
                        reviewRecord({ entityType: 'PAYMENT', entityId: null, targetUserId: null });
                      }}
                    />
                  ) : null}
                  {attention?.reports ? (
                    <Text style={s.body}>{attention.reports} safety report(s) awaiting review</Text>
                  ) : null}
                </View>
              </View>
            ) : null}
            <View style={s.actions}>
              <Button label="Refresh notifications" onPress={() => void inbox.refetch()} disabled={inbox.isFetching} />
              {rows.some((row) => !row.readAt) ? (
                <Button
                  label="Mark visible as read"
                  loading={markRead.isPending}
                  onPress={() => markRead.mutate(rows.filter((row) => !row.readAt).map((row) => row.id))}
                />
              ) : null}
            </View>
            <ScrollView contentContainerStyle={{ gap: 12 }}>
              {inbox.isLoading ? (
                <ScreenLoading label="Loading notifications" />
              ) : inbox.isError ? (
                <ScreenError
                  title="Notifications unavailable"
                  message={errorToastMessage(inbox.error, 'Please try again.')}
                  onRetry={() => void inbox.refetch()}
                />
              ) : !rows.length ? (
                <ScreenEmpty
                  title="No admin notifications yet"
                  message="New payment and approval alerts will appear here."
                />
              ) : (
                rows.map((row) => (
                  <View key={row.id} style={[s.item, !row.readAt && s.unread]}>
                    <View style={s.header}>
                      <Text style={[s.heading, { flex: 1 }]}>{row.title}</Text>
                      {!row.readAt ? <Text style={s.new}>New</Text> : null}
                    </View>
                    <Text style={s.heading}>{row.applicantName}</Text>
                    {row.context ? <Text style={s.body}>{row.context}</Text> : null}
                    {row.amount != null ? (
                      <Text style={s.heading}>
                        {formatINR(row.amount, { showPaise: true })} /{' '}
                        {row.paymentMode === 'LIVE'
                          ? 'Live payment'
                          : row.paymentMode === 'TEST'
                            ? 'Test payment'
                            : 'Wallet payment'}
                      </Text>
                    ) : null}
                    {row.actionRequired ? <Text style={s.pending}>Action still required</Text> : null}
                    <Text style={s.body}>{row.content}</Text>
                    <Text style={s.meta}>
                      {new Date(row.createdAt).toLocaleString('en-IN')} ·{' '}
                      {row.status ?? row.guideStatus ?? 'Awaiting review'}
                    </Text>
                    <View style={s.actions}>
                      <Button
                        label={
                          row.entityType === 'PAYMENT'
                            ? 'View payment and payout'
                            : row.entityType === 'SAFETY_REPORT'
                              ? 'Review safety record'
                              : 'Review guide application'
                        }
                        disabled={markRead.isPending || row.available === false}
                        onPress={() =>
                          void openRecord(
                            {
                              entityType: row.entityType ?? 'GUIDE',
                              entityId: row.entityId ?? row.guideProfileId,
                              targetUserId: row.targetUserId ?? null,
                            },
                            row.id,
                            !row.readAt,
                          )
                        }
                      />
                      {!row.readAt ? (
                        <Button
                          label="Mark as read"
                          disabled={markRead.isPending}
                          onPress={() => markRead.mutate([row.id])}
                        />
                      ) : null}
                    </View>
                  </View>
                ))
              )}
              {inbox.hasNextPage ? (
                <Button
                  label="Load earlier notifications"
                  loading={inbox.isFetchingNextPage}
                  onPress={() => void inbox.fetchNextPage()}
                />
              ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}
const s = StyleSheet.create({
  attention: { padding: 12, borderRadius: 10, backgroundColor: '#fffbeb', gap: 8 },
  pending: { color: '#92400e', fontWeight: '600', fontSize: 12 },
  trigger: {
    flexDirection: 'row',
    gap: 9,
    alignItems: 'center',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#fff',
  },
  heading: { fontSize: 14, fontWeight: '700', color: '#172554' },
  badge: {
    backgroundColor: '#b91c1c',
    color: '#fff',
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 12,
    fontWeight: '700',
  },
  backdrop: {
    flex: 1,
    padding: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(15,23,42,0.5)',
  },
  panel: {
    backgroundColor: '#fff',
    padding: 20,
    borderRadius: 16,
    width: '100%',
    maxWidth: 720,
    maxHeight: '90%',
    gap: 16,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 22, fontWeight: '800', color: '#0f172a' },
  body: { color: '#475569', lineHeight: 21, marginTop: 5 },
  actions: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  item: { padding: 16, gap: 8, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12 },
  unread: { backgroundColor: '#eff6ff', borderColor: '#bfdbfe' },
  new: { color: '#1d4ed8', fontWeight: '700' },
  meta: { color: '#64748b', fontSize: 12 },
});
