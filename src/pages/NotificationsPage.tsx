import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNow } from 'date-fns';
import {
  BellIcon,
  CheckCircleIcon,
  UserGroupIcon,
  BanknotesIcon,
  CubeIcon,
} from '@heroicons/react/24/outline';
import clsx from 'clsx';
import { Pagination } from '../components/ui/Pagination';
import api from '../services/api';

interface NotificationItem {
  id: number;
  title: string;
  body: string;
  notif_type: string;
  action_data: Record<string, unknown>;
  is_read: boolean;
  created_at: string;
}

interface PaginatedNotifications {
  count: number;
  next: string | null;
  previous: string | null;
  results: NotificationItem[];
  unread_count: number;
  // Per-section totals for the current read filter (absent on older backends).
  section_counts?: Record<NotifSection, number>;
}

function getNotifLink(n: NotificationItem): string | null {
  const d = n.action_data;
  const t = n.notif_type;
  if (t.startsWith('thrift') && d.group_uuid) return `/thrift/${d.group_uuid}`;
  if (d.group_id) return `/ajo/${d.group_id}`;
  if (d.business_id) return '/inventory/business';
  return null;
}

function timeAgo(dateStr: string): string {
  try {
    return formatDistanceToNow(new Date(dateStr), { addSuffix: true });
  } catch {
    return dateStr;
  }
}

// Which Scribe section a notification came from. The backend prefixes every
// Thrift/Inventory notif_type with its section; un-prefixed types are Ajo
// groups. Icons match the sidebar's icon for that section.
type NotifSection = 'ajo' | 'thrift' | 'inventory';

function notifSection(type: string): NotifSection {
  if (type.startsWith('thrift')) return 'thrift';
  if (type.startsWith('inventory')) return 'inventory';
  return 'ajo';
}

const SECTION_LABEL: Record<NotifSection, string> = {
  ajo: 'Ajo Groups',
  thrift: 'Thrift',
  inventory: 'Inventory',
};

type SectionKey = 'all' | NotifSection;

const SECTION_TABS: { key: SectionKey; label: string; Icon?: typeof UserGroupIcon; color?: string }[] = [
  { key: 'all',       label: 'All' },
  { key: 'ajo',       label: 'Ajo Groups', Icon: UserGroupIcon, color: 'text-(--primary)' },
  { key: 'thrift',    label: 'Thrift',     Icon: BanknotesIcon, color: 'text-blue-600' },
  { key: 'inventory', label: 'Inventory',  Icon: CubeIcon,      color: 'text-purple-600' },
];

const SECTION_CHIP: Record<NotifSection, string> = {
  ajo: 'bg-(--primary)/15 text-(--primary)',
  thrift: 'bg-blue-500/15 text-blue-600',
  inventory: 'bg-purple-500/15 text-purple-600',
};


// Same icon the sidebar uses for each section, so a notification's origin is
// recognisable at a glance: people = Ajo, banknotes = Thrift, cube = Inventory.
function NotifIcon({ type }: { type: string }) {
  // Same box for every section; icon shape and colour identify the section.
  const section = notifSection(type);
  if (section === 'thrift') return <BanknotesIcon className="h-5 w-5 text-blue-600" />;
  if (section === 'inventory') return <CubeIcon className="h-5 w-5 text-purple-600" />;
  return <UserGroupIcon className="h-5 w-5 text-(--primary)" />;
}

function notifBg(type: string, isRead: boolean): string {
  if (isRead) return 'bg-(--surface)';
  if (type.includes('approved') || type.includes('confirmed')) return 'bg-green-50 dark:bg-green-950/30';
  if (type.includes('rejected') || type.includes('disputed') || type.includes('out_of_stock'))
    return 'bg-red-50 dark:bg-red-950/30';
  if (type.includes('pending') || type.includes('submitted') || type.includes('low_stock') || type.includes('expiry'))
    return 'bg-yellow-50 dark:bg-yellow-950/30';
  return 'bg-blue-50 dark:bg-blue-950/30';
}

type FilterKey = 'all' | 'unread';

export default function NotificationsPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [section, setSection] = useState<SectionKey>('all');
  const [page, setPage] = useState(1);

  const { data, isLoading } = useQuery<PaginatedNotifications>({
    queryKey: ['notifications-page', filter, section, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page) });
      if (filter === 'unread') params.set('unread', 'true');
      if (section !== 'all') params.set('section', section);
      return api.get(`/notifications/?${params}`).then((r) => r.data);
    },
    refetchInterval: 30_000,
  });

  const markAllMutation = useMutation({
    mutationFn: () => api.post('/notifications/mark-all-read/'),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['notifications'] });
      qc.invalidateQueries({ queryKey: ['notifications-page'] });
    },
  });

  const markOneMutation = useMutation({
    mutationFn: (id: number) => api.post(`/notifications/${id}/read/`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['notifications'] });
      qc.invalidateQueries({ queryKey: ['notifications-page'] });
    },
  });

  const items = data?.results ?? [];
  const unreadCount = data?.unread_count ?? 0;
  const displayed = items;
  const totalCount = data?.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / 20));
  const sectionCounts = data?.section_counts;
  // Count across all sections for the current read filter, so the "All" read
  // pill doesn't shrink when a section tab is picked.
  const allSectionsCount = sectionCounts
    ? sectionCounts.ajo + sectionCounts.thrift + sectionCounts.inventory
    : totalCount;

  function handleClick(n: NotificationItem) {
    if (!n.is_read) markOneMutation.mutate(n.id);
    const link = getNotifLink(n);
    if (link) navigate(link);
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-(--text-primary)">Notifications</h1>
          <p className="text-sm text-(--text-secondary)">
            {unreadCount > 0 ? `${unreadCount} unread` : 'All caught up'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => markAllMutation.mutate()}
          disabled={unreadCount === 0 || markAllMutation.isPending}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-(--border) text-sm font-semibold text-(--text-secondary) hover:text-(--text-primary) disabled:opacity-40 transition-colors"
        >
          <CheckCircleIcon className="h-4 w-4" />
          Mark all read
        </button>
      </div>

      {/* Filter pills */}
      <div className="flex gap-2">
        {(['all', 'unread'] as FilterKey[]).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => { setFilter(f); setPage(1); }}
            className={clsx(
              'px-4 py-1.5 rounded-full text-sm font-semibold transition-colors capitalize',
              filter === f
                ? 'bg-(--accent) text-white'
                : 'bg-(--surface) border border-(--border) text-(--text-secondary) hover:text-(--text-primary)',
            )}
          >
            {f === 'all'
              ? (filter === 'all' ? `All (${allSectionsCount})` : 'All')
              : `Unread (${unreadCount})`}
          </button>
        ))}
      </div>

      {/* Section tabs */}
      <div role="tablist" aria-label="Notification section" className="flex gap-1 overflow-x-auto border-b border-(--border)">
        {SECTION_TABS.map(({ key, label, Icon, color }) => {
          const active = section === key;
          const count = key === 'all' ? allSectionsCount : sectionCounts?.[key];
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => { setSection(key); setPage(1); }}
              className={clsx(
                'inline-flex items-center gap-1.5 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-semibold transition-colors',
                active
                  ? 'border-(--primary) text-(--text-primary)'
                  : 'border-transparent text-(--text-secondary) hover:text-(--text-primary)',
              )}
            >
              {Icon && <Icon className={clsx('h-4 w-4', color)} aria-hidden="true" />}
              {label}
              {count !== undefined && (
                <span className="text-xs font-medium text-(--text-muted)">{count}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Loading skeletons */}
      {isLoading && (
        <div className="space-y-3">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-20 rounded-xl bg-(--surface) border border-(--border) skeleton" />
          ))}
        </div>
      )}

      {/* Empty state */}
      {!isLoading && displayed.length === 0 && (
        <div className="text-center py-16">
          <BellIcon className="h-12 w-12 text-(--text-muted) mx-auto mb-3" />
          <p className="text-(--text-muted) text-sm">
            {filter === 'unread' ? 'No unread notifications' : 'No notifications'}
            {section !== 'all' ? ` in ${SECTION_LABEL[section]}.` : filter === 'unread' ? '.' : ' yet.'}
          </p>
        </div>
      )}

      {/* Notification list */}
      <div className="space-y-2 pb-2">
        {displayed.map((n) => {
          const hasLink = !!getNotifLink(n);
          const Tag = hasLink ? 'button' : 'div';
          return (
            <Tag
              key={n.id}
              {...(hasLink ? { type: 'button' as const, onClick: () => handleClick(n) } : {})}
              className={clsx(
                'w-full text-left rounded-xl border border-(--border) p-4 transition-all',
                notifBg(n.notif_type, n.is_read),
                hasLink ? 'cursor-pointer hover:border-(--primary)/40 hover:shadow-sm' : '',
                !n.is_read ? 'border-l-4 border-l-blue-400' : '',
              )}
            >
              <div className="flex items-start gap-3">
                <div className="shrink-0 h-9 w-9 rounded-xl flex items-center justify-center bg-(--surface) border border-(--border) shadow-sm">
                  <NotifIcon type={n.notif_type} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <p className={clsx('text-sm font-semibold text-(--text-primary)', !n.is_read && 'font-bold')}>
                      {n.title}
                    </p>
                    {!n.is_read && (
                      <span className="shrink-0 h-2 w-2 rounded-full bg-blue-500 mt-1.5" />
                    )}
                  </div>
                  <p className="text-sm text-(--text-secondary) mt-0.5 leading-snug">{n.body}</p>
                  <div className="flex items-center gap-2 mt-1.5">
                    <span className={clsx(
                      'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
                      SECTION_CHIP[notifSection(n.notif_type)],
                    )}>
                      {SECTION_LABEL[notifSection(n.notif_type)]}
                    </span>
                    <p className="text-xs text-(--text-muted)">{timeAgo(n.created_at)}</p>
                  </div>
                </div>
              </div>
            </Tag>
          );
        })}
      </div>

      <Pagination page={page} totalPages={totalPages} totalCount={totalCount} pageSize={20} onChange={setPage} />
    </div>
  );
}
