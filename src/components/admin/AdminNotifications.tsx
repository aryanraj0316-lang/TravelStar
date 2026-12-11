import React, { useState } from 'react';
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
    refetchInterval: 15_000,
  });
}
export function AdminNotifications({
  token,
  inbox,
  reviewGuide,
}: {
  token: string;
  inbox: ReturnType<typeof useAdminNotifications>;
  reviewGuide: (id: string) => void;
}) {
  const [open, setOpen] = useState(false),
    client = useQueryClient();
  const rows = inbox.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    count = inbox.data?.pages[0]?.count ?? 0;
  const markRead = useMutation({
    mutationFn: async (ids: string[]) => {
      for (let offset = 0; offset < ids.length; offset += 50)
        await apiService.markAdminNotificationsRead(token, ids.slice(offset, offset + 50));
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['admin-notifications'] }),
    onError: (e) => toast(errorToastMessage(e, 'Could not mark these notifications as read.'), 'error'),
  });
  const openGuide = async (id: string, noticeId: string, unread: boolean) => {
    if (unread) {
      try {
        await markRead.mutateAsync([noticeId]);
      } catch {
        return;
      }
    }
    setOpen(false);
    reviewGuide(id);
  };
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Admin notifications, ${count} unread`}
        onPress={() => setOpen(true)}
        style={s.trigger}
      >
        <Bell size={18} color="#1e3a8a" />
        <Text style={s.heading}>Notifications</Text>
        {count ? (
          <Text accessibilityLiveRegion="polite" style={s.badge}>
            {count > 99 ? '99+' : count}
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
                  New guide applications and document resubmissions. Updates automatically every 15 seconds.
                </Text>
              </View>
              <Button label="Close" onPress={() => setOpen(false)} />
            </View>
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
                <ScreenEmpty title="No admin notifications yet" message="New guide applications will appear here." />
              ) : (
                rows.map((row) => (
                  <View key={row.id} style={[s.item, !row.readAt && s.unread]}>
                    <View style={s.header}>
                      <Text style={[s.heading, { flex: 1 }]}>{row.title}</Text>
                      {!row.readAt ? <Text style={s.new}>New</Text> : null}
                    </View>
                    <Text style={s.heading}>{row.applicantName}</Text>
                    <Text style={s.body}>{row.content}</Text>
                    <Text style={s.meta}>
                      {new Date(row.createdAt).toLocaleString('en-IN')} ·{' '}
                      {row.guideStatus === 'VERIFIED'
                        ? 'Approved'
                        : row.guideStatus === 'REJECTED'
                          ? 'Changes requested'
                          : 'Awaiting review'}
                    </Text>
                    <View style={s.actions}>
                      <Button
                        label="Review guide application"
                        disabled={markRead.isPending}
                        onPress={() => void openGuide(row.guideProfileId, row.id, !row.readAt)}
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
