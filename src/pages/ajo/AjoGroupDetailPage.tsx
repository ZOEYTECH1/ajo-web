import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useQueries, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import clsx from 'clsx';
import {
  ChevronLeftIcon, ChevronUpIcon, ChevronDownIcon,
  UserGroupIcon, CalendarIcon, KeyIcon,
  PaperClipIcon, CheckCircleIcon, XCircleIcon, PlusIcon,
  Cog6ToothIcon, ArrowPathIcon, ClipboardDocumentIcon,
  ExclamationTriangleIcon, EyeIcon, ArrowRightStartOnRectangleIcon,
  TrophyIcon, ClockIcon,
} from '@heroicons/react/24/outline';
import { Table, type Column } from '../../components/ui/Table';
import { Modal } from '../../components/ui/Modal';
import api from '../../services/api';
import useAuthStore from '../../store/useAuthStore';
import { useGroupSocket } from '../../hooks/useGroupSocket';
import { cloudinaryUrl } from '../../lib/cloudinary';

// ── API shapes ────────────────────────────────────────────────────────────────

interface UserSnap {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
}

interface Group {
  id: number;
  name: string;
  description: string;
  rules?: string;
  contribution_frequency: string;
  contribution_amount: string;
  collection_day?: number | null;
  member_count: number;
  invite_code: string;
  is_on_trial: boolean;
  is_subscription_active: boolean;
  admin: UserSnap;
  sub_admin: UserSnap | null;
  created_at: string;
  grace_period_days?: number;
}

interface Membership {
  id: number;
  user: UserSnap;
  user_name?: string;
  user_email?: string;
  status: string;
  joined_at: string | null;
  total_approved: string;
  consecutive_default_streak: number;
}

interface Payment {
  id: number;
  submitted_by: UserSnap;
  cycle_number: number | null;
  amount_entered: string;
  status: string;
  submitted_at: string;
  receipt_image?: string | null;
  rejection_reason?: string;
}

interface PaginatedPayments {
  count: number;
  next: string | null;
  previous: string | null;
  results: Payment[];
  status_counts: { all: number; pending: number; approved: number; rejected: number };
}

interface Cycle {
  id: number;
  cycle_number: number;
  round_number: number;
  slot_number: number;
  start_date: string;
  end_date: string;
  status: string;
  is_over: boolean;
  total_member_count: number;
  can_normal_close: boolean;
  force_close_requested: boolean;
  force_close_acceptor_count: number;
  // Whether the viewing user has already accepted the pending early close.
  // Optional so an older backend (field absent) still shows the button.
  has_accepted_force_close?: boolean;
  collector_id: number | null;
  collector_name: string | null;
}

interface RemovalProposal {
  id: number;
  target_membership: number;
  target_name: string;
  target_user_id: number;
  status: string;
  eligible_count: number;
  yes_count: number;
  no_count: number;
  current_user_vote: boolean | null;
  created_at: string;
}

interface CollectionOrderEntry {
  id: number;
  user_id: number;
  full_name: string;
  profile_photo: string | null;
  collection_slot: number;
}

interface Defaulter {
  id: number;
  user: { id: number; first_name: string; last_name: string; profile_photo?: string | null };
  total_approved: string;
}

interface DefaultersResponse {
  cycle_number: number;
  end_date: string;
  status: string;
  visible_from: string;
  grace_period_active: boolean;
  defaulters: Defaulter[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatCurrency(v: string | number) {
  return new Intl.NumberFormat('en-NG', {
    style: 'currency', currency: 'NGN', maximumFractionDigits: 0,
  }).format(Number(v));
}

function fullName(u: UserSnap) {
  return `${u.first_name} ${u.last_name}`.trim() || 'Member';
}

// Derived from the cycle's own end_date/is_over (server-authoritative) rather
// than a locally reconstructed day-count — mirrors the mobile app's identical
// helper, since a cycle IS one period (Group.compute_cycle_end_date backend).
// Whole calendar-day difference between today (viewer's local date) and a
// "YYYY-MM-DD" date string — deliberately not Date.now() minus a timestamp,
// which mixes a precise moment with a date-only value and rounds unstably
// near the boundary (e.g. 9pm, a few hours before a date's UTC midnight,
// would round the "1 day away" diff down to 0).
function daysFromToday(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = Date.UTC(y, m - 1, d);
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target - today) / 86_400_000);
}

// t is passed in explicitly -- these are module-level helpers, not
// components, so they have no hook access of their own. `any` here rather
// than TFunction's own overloaded signature, which TS can't cleanly narrow
// to a plain (key, options) => string shape for this kind of pass-through.
type TFn = (key: string, options?: any) => string;

function computePeriodLabel(cycle: Cycle, t: TFn): string {
  const diffDays = daysFromToday(cycle.end_date);
  if (cycle.is_over) {
    const overdue = Math.abs(diffDays);
    return t('groupDetail.overdueDays', { count: overdue });
  }
  if (diffDays === 0) return t('groupDetail.endsToday');
  return t('groupDetail.daysLeft', { count: diffDays });
}

// A cycle is already fully live (collecting, payable) from the moment it's
// created, regardless of start_date — this label is purely so a cycle
// dated for the future doesn't show a misleading end-date countdown before
// it's actually begun. It does not affect payment/collection behavior.
function computeStartLabel(cycle: Cycle, t: TFn): string | null {
  const diffDays = daysFromToday(cycle.start_date);
  if (diffDays <= 0) return null;
  if (diffDays === 1) return t('groupDetail.startsTomorrow');
  return t('groupDetail.startsInDays', { count: diffDays });
}

// ── Round progress card ─────────────────────────────────────────────────────
function RoundProgressCard({
  activeCycle, roundJustCompleted, lastClosedCycle,
}: {
  activeCycle: Cycle | undefined;
  roundJustCompleted: boolean;
  lastClosedCycle: Cycle | undefined;
}) {
  const { t } = useTranslation();
  if (!activeCycle) {
    return (
      <div className="bg-(--surface) rounded-xl shadow-sm border border-(--border) p-5 flex items-center gap-4">
        <div className={clsx(
          'h-11 w-11 rounded-xl flex items-center justify-center shrink-0',
          roundJustCompleted ? 'bg-(--primary-tint)' : 'bg-(--bg)',
        )}>
          {roundJustCompleted
            ? <TrophyIcon className="h-5 w-5 text-(--primary)" />
            : <ClockIcon className="h-5 w-5 text-(--text-muted)" />}
        </div>
        <div>
          <p className="font-bold text-(--text-primary)">
            {roundJustCompleted ? t('groupDetail.roundProgress.roundComplete', { number: lastClosedCycle?.round_number }) : t('groupDetail.roundProgress.noActiveCycle')}
          </p>
          <p className="text-sm text-(--text-secondary) mt-0.5">
            {roundJustCompleted ? t('groupDetail.roundProgress.everyMemberCollected') : t('groupDetail.roundProgress.startFromCyclesTab')}
          </p>
        </div>
      </div>
    );
  }

  const cycle = activeCycle;
  const startLabel = computeStartLabel(cycle, t as unknown as TFn);
  const pct = startLabel || cycle.total_member_count <= 0
    ? 0
    : Math.min(100, Math.max(0, (cycle.slot_number / cycle.total_member_count) * 100));
  const periodLabel = computePeriodLabel(cycle, t as unknown as TFn);

  return (
    <div className="bg-(--surface) rounded-xl shadow-sm border border-(--border) p-5">
      <div className="flex items-center gap-4">
        <div className="h-11 w-11 rounded-xl bg-(--primary-tint) flex items-center justify-center shrink-0">
          <ArrowPathIcon className="h-5 w-5 text-(--primary)" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-lg font-extrabold text-(--text-primary)">{t('groupDetail.roundProgress.round', { number: cycle.round_number })}</p>
          <p className="text-xs text-(--text-secondary) mt-0.5">
            {t('groupDetail.roundProgress.cycleOfTotal', { number: cycle.cycle_number, total: cycle.total_member_count })}
          </p>
        </div>
        <StatusBadge value={cycle.status} />
      </div>

      <div className="mt-4">
        <div className="h-2 rounded-full bg-(--bg) overflow-hidden">
          <div
            className="h-full rounded-full bg-gradient-to-r from-(--primary-light) to-(--primary) transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="flex items-center justify-between mt-1.5">
          {startLabel ? (
            <p className="text-xs font-semibold text-(--text-muted)">{startLabel}</p>
          ) : (
            <>
              <p className="text-xs text-(--text-muted)">
                {t('groupDetail.roundProgress.memberCollecting', { slot: cycle.slot_number, total: cycle.total_member_count })}
              </p>
              {periodLabel && (
                <p className={clsx('text-xs font-semibold', cycle.is_over ? 'text-red-600' : 'text-(--primary)')}>
                  {periodLabel}
                </p>
              )}
            </>
          )}
        </div>
      </div>

      <div className="mt-3 pt-3 border-t border-(--border) flex items-center gap-1.5 text-xs text-(--text-secondary)">
        <CalendarIcon className="h-3.5 w-3.5 text-(--text-muted)" />
        {format(new Date(cycle.start_date), 'dd MMM yyyy')} – {format(new Date(cycle.end_date), 'dd MMM yyyy')}
        {cycle.force_close_requested
          ? ` · ${t('groupDetail.roundProgress.acceptedEarlyClose', { accepted: cycle.force_close_acceptor_count, total: cycle.total_member_count })}`
          : ''}
      </div>
    </div>
  );
}

function StatusBadge({ value }: { value: string }) {
  const { t } = useTranslation();
  const s = value.toLowerCase();
  const label = t(`groupDetail.statusValues.${s}`, { defaultValue: value });
  return (
    <span className={clsx(
      'inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium capitalize',
      s === 'approved' || s === 'active' || s === 'confirmed'
        ? 'bg-green-100 text-green-700'
        : s === 'pending'
        ? 'bg-yellow-100 text-yellow-700'
        : s === 'rejected' || s === 'closed'
        ? 'bg-red-100 text-red-600'
        : 'bg-(--bg) text-(--text-secondary)',
    )}>
      {label}
    </span>
  );
}

// ── Shared style constants ────────────────────────────────────────────────────

const inputCls =
  'w-full rounded-lg border border-(--border) bg-(--surface) text-(--text-primary) px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-(--primary)';
const orangeBtn =
  'rounded-lg bg-(--accent) text-white px-4 py-2 text-sm font-semibold hover:bg-(--accent-dark) hover:shadow-md shadow-sm disabled:opacity-50 transition-all duration-150 active:scale-[0.97] disabled:active:scale-100';
const cancelBtn =
  'rounded-lg surface-soft-sm surface-soft-interactive text-(--text-secondary) px-4 py-2 text-sm font-semibold hover:bg-(--primary-tint)/30';

// ── Submit Payment Modal ──────────────────────────────────────────────────────

function SubmitPaymentModal({
  groupId,
  groupName,
  contributionAmount,
  onClose,
}: {
  groupId: number;
  groupName: string;
  contributionAmount: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [amount, setAmount] = useState(String(Math.round(Number(contributionAmount))));
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [success, setSuccess] = useState(false);

  const mutation = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append('amount_entered', amount.trim());
      if (file) form.append('receipt_image', file);
      return api.post(`/groups/${groupId}/payments/`, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group-payments', String(groupId)] });
      setSuccess(true);
    },
    onError: (e: any) => {
      const d = e.response?.data;
      setErr(
        d?.amount_entered?.[0] ?? d?.receipt_image?.[0] ??
        d?.non_field_errors?.[0] ?? d?.detail ?? t('groupDetail.submitPayment.errors.somethingWrong'),
      );
    },
  });

  function handleFile(f: File | null) {
    setFile(f);
    if (f) setPreview(URL.createObjectURL(f));
    else setPreview(null);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    const amt = Number(amount.trim());
    if (!amount.trim() || isNaN(amt) || amt <= 0) {
      setErr(t('groupDetail.submitPayment.errors.invalidAmount'));
      return;
    }
    if (!file) {
      setErr(t('groupDetail.submitPayment.errors.noReceipt'));
      return;
    }
    mutation.mutate();
  }

  if (success) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div className="bg-(--surface) border border-(--border) rounded-2xl shadow-(--shadow-soft-lg) p-8 max-w-sm w-full text-center space-y-4">
          <CheckCircleIcon className="h-16 w-16 text-green-500 mx-auto" />
          <h2 className="text-xl font-bold text-(--text-primary)">{t('groupDetail.submitPayment.submitted')}</h2>
          <p className="text-sm text-(--text-secondary)">
            {t('groupDetail.submitPayment.pendingReview')}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="w-full mt-2 rounded-lg bg-(--accent) text-white py-2.5 font-semibold hover:bg-(--accent-dark) hover:shadow-md shadow-sm transition-all duration-150 active:scale-[0.97]"
          >
            {t('groupDetail.submitPayment.backToGroup')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-(--surface) border border-(--border) rounded-2xl shadow-(--shadow-soft-lg) w-full max-w-md">
        <div className="flex items-center justify-between px-6 py-4 border-b border-(--border)">
          <h2 className="text-lg font-bold text-(--text-primary)">{t('groupDetail.submitPayment.title')}</h2>
          <button type="button" onClick={onClose} aria-label={t('groupDetail.submitPayment.closeDialog')} className="text-(--text-muted) hover:text-(--text-primary)">
            <XCircleIcon className="h-6 w-6" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          <p className="text-sm text-(--text-secondary)">
            {t('groupDetail.submitPayment.groupLabel')} <span className="font-medium text-(--text-primary)">{groupName}</span>
          </p>

          <div>
            <label htmlFor="submit-payment-amount" className="block text-sm font-semibold text-(--text-secondary) mb-1">{t('groupDetail.submitPayment.amountLabel')}</label>
            <input
              id="submit-payment-amount"
              type="number"
              min="1"
              value={amount}
              onChange={(e) => { setAmount(e.target.value); setErr(''); }}
              className={inputCls}
              placeholder={String(Math.round(Number(contributionAmount)))}
            />
          </div>

          <div>
            <label className="block text-sm font-semibold text-(--text-secondary) mb-1">{t('groupDetail.submitPayment.receiptLabel')}</label>
            {preview ? (
              <div className="relative rounded-xl overflow-hidden border border-(--border)">
                <img src={preview} alt="Receipt preview" className="w-full h-48 object-cover" />
                <button
                  type="button"
                  onClick={() => handleFile(null)}
                  aria-label={t('groupDetail.submitPayment.removeReceiptA11y')}
                  className="absolute top-2 right-2 bg-red-100 text-red-600 rounded-full p-1 hover:bg-red-200 transition-colors"
                >
                  <XCircleIcon className="h-5 w-5" aria-hidden="true" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="w-full rounded-xl border-2 border-dashed border-(--border) py-8 flex flex-col items-center gap-2 hover:border-(--primary-light) hover:bg-(--primary-tint) transition-colors"
              >
                <PaperClipIcon className="h-8 w-8 text-(--text-muted)" />
                <span className="text-sm font-medium text-(--text-secondary)">{t('groupDetail.submitPayment.attachReceipt')}</span>
                <span className="text-xs text-(--text-muted)">{t('groupDetail.submitPayment.clickToChoose')}</span>
              </button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => handleFile(e.target.files?.[0] ?? null)}
            />
          </div>

          {err && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">{err}</p>
          )}

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={onClose} className={`flex-1 ${cancelBtn}`}>{t('common.cancel')}</button>
            <button
              type="submit"
              disabled={mutation.isPending || !amount.trim() || !file}
              className={`flex-1 ${orangeBtn}`}
            >
              {mutation.isPending ? t('groupDetail.submitPayment.submitting') : t('groupDetail.submitPayment.submitBtn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Reject Reason Modal ───────────────────────────────────────────────────────

function RejectModal({
  open,
  onConfirm,
  onCancel,
  loading = false,
}: {
  open: boolean;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  // The modal now stays mounted (Modal's Transition handles show/hide), so
  // reset the textarea each time it's freshly opened rather than relying on
  // unmount to clear it — otherwise a leftover reason from a previous reject
  // would still be sitting there for the next payment.
  useEffect(() => {
    if (open) setReason('');
  }, [open]);
  return (
    <Modal open={open} onClose={onCancel} title={t('groupDetail.rejectModal.title')} size="sm">
      <div className="space-y-4">
        <p className="text-sm text-(--text-secondary)">
          {t('groupDetail.rejectModal.hint')}
        </p>
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          placeholder={t('groupDetail.rejectModal.placeholder')}
          className="w-full rounded-lg border border-(--border) px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400"
        />
        <div className="flex gap-3">
          <button type="button" onClick={onCancel} disabled={loading} className={`${cancelBtn} disabled:opacity-50`}>{t('common.cancel')}</button>
          <button
            type="button"
            onClick={() => onConfirm(reason.trim())}
            disabled={loading}
            className="flex-1 rounded-lg bg-red-600 text-white py-2 text-sm font-semibold hover:bg-red-700 disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            {loading && <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>}
            {loading ? t('groupDetail.rejectModal.rejecting') : t('groupDetail.rejectModal.reject')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Receipt Viewer Modal ──────────────────────────────────────────────────────

function ReceiptViewerModal({ url, onClose }: { url: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={onClose}
    >
      <div
        className="relative max-w-2xl w-full flex flex-col items-center"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute -top-10 right-0 text-white/80 hover:text-white text-sm flex items-center gap-1"
        >
          <XCircleIcon className="h-6 w-6" aria-hidden="true" />
          <span>{t('groupDetail.receiptViewer.close')}</span>
        </button>
        <img
          src={cloudinaryUrl(url, 1200, 1200, { crop: 'limit' })}
          alt={t('groupDetail.receiptViewer.alt')}
          className="rounded-xl object-contain max-h-[80vh] w-full"
        />
      </div>
    </div>
  );
}

// ── Group Settings Modal ──────────────────────────────────────────────────────

function GroupSettingsModal({
  group,
  onClose,
}: {
  group: Group;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [form, setForm] = useState({
    name: group.name,
    description: group.description ?? '',
    rules: group.rules ?? '',
    grace_period_days: String(group.grace_period_days ?? 0),
  });
  const [err, setErr] = useState('');
  const [success, setSuccess] = useState(false);

  const mutation = useMutation({
    mutationFn: () =>
      api.patch(`/groups/${group.id}/`, {
        name: form.name.trim(),
        description: form.description.trim(),
        rules: form.rules.trim(),
        grace_period_days: Math.min(30, Math.max(0, Number(form.grace_period_days) || 0)),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group', String(group.id)] });
      setSuccess(true);
      setTimeout(onClose, 800);
    },
    onError: (e: any) => {
      const d = e.response?.data;
      const first = Object.values(d ?? {})[0];
      setErr(d?.detail ?? (Array.isArray(first) ? (first as string[])[0] : String(first ?? t('groupDetail.settingsModal.errors.somethingWrong'))));
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (!form.name.trim()) { setErr(t('groupDetail.settingsModal.errors.nameRequired')); return; }
    mutation.mutate();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-(--surface) border border-(--border) rounded-2xl shadow-(--shadow-soft-lg) w-full max-w-md">
        <div className="flex items-center justify-between px-6 py-4 border-b border-(--border)">
          <h2 className="text-lg font-bold text-(--text-primary)">{t('groupDetail.settingsModal.title')}</h2>
          <button type="button" onClick={onClose} aria-label={t('groupDetail.settingsModal.closeDialog')} className="text-(--text-muted) hover:text-(--text-primary)">
            <XCircleIcon className="h-6 w-6" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {/* Read-only group config */}
          <div className="rounded-lg bg-(--bg) border border-(--border) px-4 py-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <span className="text-(--text-secondary)">{t('groupDetail.settingsModal.contribution')}</span>
            <span className="font-medium text-(--text-primary)">{formatCurrency(group.contribution_amount)}</span>
            <span className="text-(--text-secondary)">{t('groupDetail.settingsModal.frequency')}</span>
            <span className="font-medium text-(--text-primary) capitalize">{group.contribution_frequency}</span>
            {group.collection_day != null && (
              <>
                <span className="text-(--text-secondary)">{t('groupDetail.settingsModal.collectionDay')}</span>
                <span className="font-medium text-(--text-primary)">{group.collection_day}</span>
              </>
            )}
          </div>

          <div>
            <label htmlFor="gs-name" className="block text-sm font-semibold text-(--text-secondary) mb-1">{t('groupDetail.settingsModal.nameLabel')}</label>
            <input
              id="gs-name"
              type="text"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="gs-description" className="block text-sm font-semibold text-(--text-secondary) mb-1">{t('groupDetail.settingsModal.descriptionLabel')}</label>
            <textarea
              id="gs-description"
              rows={3}
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="gs-rules" className="block text-sm font-semibold text-(--text-secondary) mb-1">{t('groupDetail.settingsModal.rulesLabel')}</label>
            <textarea
              id="gs-rules"
              rows={3}
              value={form.rules}
              onChange={(e) => setForm((f) => ({ ...f, rules: e.target.value }))}
              placeholder={t('groupDetail.settingsModal.rulesPlaceholder')}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="gs-grace" className="block text-sm font-semibold text-(--text-secondary) mb-1">
              {t('groupDetail.settingsModal.gracePeriodLabel')}
            </label>
            <input
              id="gs-grace"
              type="number"
              min="0"
              max="30"
              value={form.grace_period_days}
              onChange={(e) => setForm((f) => ({ ...f, grace_period_days: e.target.value }))}
              className={inputCls}
            />
          </div>

          {err && <p role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">{err}</p>}
          {success && <p className="text-sm text-green-600 bg-green-50 rounded-lg px-3 py-2">{t('groupDetail.settingsModal.saved')}</p>}

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={onClose} className={cancelBtn}>{t('common.cancel')}</button>
            <button type="submit" disabled={mutation.isPending} className={orangeBtn}>
              {mutation.isPending ? t('groupDetail.settingsModal.saving') : t('groupDetail.settingsModal.saveSettings')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Start Cycle Modal ─────────────────────────────────────────────────────────

function StartCycleModal({
  open,
  groupId,
  onClose,
}: {
  open: boolean;
  groupId: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [startDate, setStartDate] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (open) { setStartDate(''); setErr(''); }
  }, [open]);

  const mutation = useMutation({
    mutationFn: () =>
      api.post(`/groups/${groupId}/cycles/`, { start_date: startDate }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group-cycles', String(groupId)] });
      onClose();
    },
    onError: (e: any) => {
      const d = e.response?.data;
      const first = Object.values(d ?? {})[0];
      setErr(d?.detail ?? (Array.isArray(first) ? (first as string[])[0] : String(first ?? t('groupDetail.startCycleModal.errors.somethingWrong'))));
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (!startDate) { setErr(t('groupDetail.startCycleModal.errors.startDateRequired')); return; }
    mutation.mutate();
  }

  return (
    <Modal open={open} onClose={onClose} title={t('groupDetail.startCycleModal.title')} size="sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="sc-start" className="block text-sm font-semibold text-(--text-secondary) mb-1">{t('groupDetail.startCycleModal.startDateLabel')}</label>
          <input
            id="sc-start"
            type="date"
            value={startDate}
            min={new Date().toISOString().slice(0, 10)}
            onChange={(e) => { setStartDate(e.target.value); setErr(''); }}
            className={inputCls}
          />
        </div>
        <p className="text-xs text-(--text-muted)">
          {t('groupDetail.startCycleModal.cycleEndHint')}
        </p>

        {err && <p role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">{err}</p>}

        <div className="flex gap-3 pt-1">
          <button type="button" onClick={onClose} className={cancelBtn}>{t('common.cancel')}</button>
          <button type="submit" disabled={mutation.isPending} className={orangeBtn}>
            {mutation.isPending ? t('groupDetail.startCycleModal.creating') : t('groupDetail.startCycleModal.createCycle')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ── Payments Tab ──────────────────────────────────────────────────────────────

function PaymentsTab({
  groupId,
  isAdmin,
  adminUserId,
  subAdminUserId,
}: {
  groupId: number;
  isAdmin: boolean;
  adminUserId: number;
  subAdminUserId: number | null;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const currentUser = useAuthStore((s) => s.user);
  const [filter, setFilter] = useState<'all' | 'pending' | 'approved' | 'rejected'>('all');
  const [page, setPage] = useState(1);
  const [rejectTarget, setRejectTarget] = useState<number | null>(null);
  const [receiptUrl, setReceiptUrl] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState('');

  const { data, isLoading } = useQuery<PaginatedPayments>({
    queryKey: ['ajo-group-payments-paged', String(groupId), filter, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page) });
      if (filter !== 'all') params.set('status', filter);
      return api.get(`/groups/${groupId}/payments/?${params}`).then((r) => r.data);
    },
  });

  const reviewMutation = useMutation({
    mutationFn: ({ paymentId, action, reason }: { paymentId: number; action: string; reason?: string }) =>
      api.patch(`/groups/${groupId}/payments/${paymentId}/`, { action, reason }),
    onMutate: () => setReviewError(''),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group-payments-paged', String(groupId)] });
      qc.invalidateQueries({ queryKey: ['ajo-group-payments', String(groupId)] });
      setRejectTarget(null);
    },
    // Previously had no onError at all -- a failed approve/reject (expired
    // session, payment already reviewed by a race, network error, etc.)
    // just did nothing visible: no message, no retry prompt, the button
    // simply stopped looking busy. Looked indistinguishable from "the
    // button doesn't work."
    onError: (e: any) => {
      setReviewError(e?.response?.data?.detail ?? t('groupDetail.paymentsTab.reviewError'));
    },
  });

  // reviewMutation is one shared mutation for the whole table (so two
  // reviews can never race against each other updating the same payment
  // list), which previously meant disabled={reviewMutation.isPending} was
  // applied identically to every row's buttons -- clicking Approve on one
  // payment visually disabled every other row's buttons too, with nothing
  // to show *which* action was actually in flight. Looked like clicking one
  // row's button was acting on all of them. `variables` (the last mutate()
  // call's arguments) says exactly which payment+action is the real one in
  // flight, so only that specific button gets the spinner -- others just
  // go inert, not identically "busy."
  const isReviewing = (paymentId: number, action: 'approve' | 'reject') =>
    reviewMutation.isPending
    && reviewMutation.variables?.paymentId === paymentId
    && reviewMutation.variables?.action === action;

  const pagePayments = data?.results ?? [];
  const totalCount = data?.count ?? 0;
  const statusCounts = data?.status_counts;
  const totalPages = Math.max(1, Math.ceil(totalCount / 10));

  function changeFilter(f: typeof filter) {
    setFilter(f);
    setPage(1);
  }

  const filterPills = [
    { key: 'all' as const,      label: t('groupDetail.paymentsTab.filterAll'),      count: statusCounts?.all      ?? totalCount },
    { key: 'pending' as const,  label: t('groupDetail.paymentsTab.filterPending'),  count: statusCounts?.pending  ?? 0 },
    { key: 'approved' as const, label: t('groupDetail.paymentsTab.filterApproved'), count: statusCounts?.approved ?? 0 },
    { key: 'rejected' as const, label: t('groupDetail.paymentsTab.filterRejected'), count: statusCounts?.rejected ?? 0 },
  ];

  const cols: Column<Record<string, unknown>>[] = [
    {
      key: 'submitted_by',
      header: t('groupDetail.paymentsTab.headers.member'),
      render: (_, row) => fullName(row.submitted_by as UserSnap),
    },
    { key: 'cycle_number', header: t('groupDetail.paymentsTab.headers.cycle'), render: (v) => String(v ?? '—') },
    { key: 'amount_entered', header: t('groupDetail.paymentsTab.headers.amount'), render: (v) => formatCurrency(v as string) },
    {
      key: 'submitted_at',
      header: t('groupDetail.paymentsTab.headers.date'),
      render: (v) => {
        try { return format(new Date(v as string), 'dd MMM yyyy'); } catch { return v as string; }
      },
    },
    { key: 'status', header: t('groupDetail.paymentsTab.headers.status'), render: (v) => <StatusBadge value={v as string} /> },
    {
      key: 'rejection_reason',
      header: t('groupDetail.paymentsTab.headers.reason'),
      render: (v) => v
        ? <span className="text-xs text-red-600">{v as string}</span>
        : <span className="text-xs text-(--text-muted)">—</span>,
    },
    {
      key: 'receipt_image',
      header: t('groupDetail.paymentsTab.headers.receipt'),
      render: (v) => {
        if (!v) return <span className="text-xs text-(--text-muted)">—</span>;
        return (
          <button
            type="button"
            onClick={() => setReceiptUrl(v as string)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 text-blue-600 text-xs font-semibold hover:bg-blue-100 transition-colors"
          >
            <EyeIcon className="h-3 w-3" />
            {t('groupDetail.paymentsTab.viewReceipt')}
          </button>
        );
      },
    },
    // Shown to the admin for everyone else's payments, and separately to
    // this round's sub-admin for the admin's own payment (self-review is
    // never allowed — see PaymentReviewView, core/views.py). Eligibility is
    // decided per row below, not just once for the whole column, since
    // which role can act depends on whose payment each specific row is.
    ...(isAdmin || (subAdminUserId !== null && currentUser?.id === subAdminUserId)
      ? [{
          key: 'id',
          header: t('groupDetail.paymentsTab.headers.actions'),
          render: (id: unknown, row: Record<string, unknown>) => {
            if ((row.status as string) !== 'pending') return <span className="text-xs text-(--text-muted)">—</span>;
            const submittedById = (row.submitted_by as { id: number } | undefined)?.id;
            const isAdminsOwnPayment = submittedById === adminUserId;
            const viewerCanReview = isAdminsOwnPayment
              ? currentUser?.id === subAdminUserId
              : isAdmin;
            if (!viewerCanReview) return <span className="text-xs text-(--text-muted)">—</span>;
            const payId = id as number;
            const approving = isReviewing(payId, 'approve');
            return (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => reviewMutation.mutate({ paymentId: payId, action: 'approve' })}
                  disabled={reviewMutation.isPending}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-green-100 text-green-700 text-xs font-semibold hover:bg-green-200 disabled:opacity-50 transition-colors"
                >
                  {approving
                    ? <svg className="animate-spin h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
                    : <CheckCircleIcon className="h-3.5 w-3.5" />}
                  {approving ? t('groupDetail.paymentsTab.approving') : t('groupDetail.paymentsTab.approve')}
                </button>
                <button
                  type="button"
                  onClick={() => setRejectTarget(payId)}
                  disabled={reviewMutation.isPending}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-red-100 text-red-600 text-xs font-semibold hover:bg-red-200 disabled:opacity-50 transition-colors"
                >
                  <XCircleIcon className="h-3.5 w-3.5" /> {t('groupDetail.paymentsTab.reject')}
                </button>
              </div>
            );
          },
        } as Column<Record<string, unknown>>]
      : []),
  ];

  return (
    <>
      {reviewError && (
        <div role="alert" className="mb-4 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-400">
          {reviewError}
        </div>
      )}

      {/* Filter pills */}
      <div className="flex gap-2 mb-4 flex-wrap">
        {filterPills.map(({ key, label, count }) => (
          <button
            key={key}
            type="button"
            onClick={() => changeFilter(key)}
            className={clsx(
              'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-colors',
              filter === key
                ? 'bg-(--accent) text-white'
                : 'bg-(--bg) text-(--text-secondary) hover:bg-(--primary-tint)/50',
            )}
          >
            {label}
            <span className={clsx(
              'inline-flex items-center justify-center h-4 min-w-[1rem] rounded-full text-[10px] font-bold px-0.5',
              filter === key ? 'bg-white/25 text-white' : 'bg-(--surface) text-(--text-muted)',
            )}>
              {count}
            </span>
          </button>
        ))}
      </div>

      <Table
        columns={cols}
        data={pagePayments as unknown as Record<string, unknown>[]}
        loading={isLoading}
        emptyMessage={t('groupDetail.paymentsTab.noneYet')}
      />

      {/* Server-side pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between mt-4 gap-3 flex-wrap">
          <p className="text-xs text-(--text-muted)">
            {t('pagination.showing', { start: (page - 1) * 10 + 1, end: Math.min(page * 10, totalCount), total: totalCount })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold surface-soft-sm surface-soft-interactive text-(--text-secondary) hover:bg-(--primary-tint)/30 disabled:opacity-40 transition-colors"
            >
              {t('groupDetail.paymentsTab.prev')}
            </button>
            <div className="flex items-center gap-1.5">
              {Array.from({ length: totalPages }, (_, i) => i + 1)
                .filter((n) => n === 1 || n === totalPages || Math.abs(n - page) <= 1)
                .reduce<(number | '…')[]>((acc, n, idx, arr) => {
                  if (idx > 0 && n - (arr[idx - 1] as number) > 1) acc.push('…');
                  acc.push(n);
                  return acc;
                }, [])
                .map((n, i) =>
                  n === '…' ? (
                    <span key={`ellipsis-${i}`} className="px-1 text-xs text-(--text-muted)">…</span>
                  ) : (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setPage(n as number)}
                      className={clsx(
                        'w-8 h-8 rounded-lg text-xs font-semibold transition-colors',
                        page === n
                          ? 'bg-(--accent) text-white'
                          : 'surface-soft-sm surface-soft-interactive text-(--text-secondary) hover:bg-(--primary-tint)/30',
                      )}
                    >
                      {n}
                    </button>
                  ),
                )}
            </div>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page === totalPages}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold surface-soft-sm surface-soft-interactive text-(--text-secondary) hover:bg-(--primary-tint)/30 disabled:opacity-40 transition-colors"
            >
              {t('groupDetail.paymentsTab.next')}
            </button>
          </div>
        </div>
      )}

      <RejectModal
        open={rejectTarget !== null}
        onConfirm={(reason) => reviewMutation.mutate({ paymentId: rejectTarget!, action: 'reject', reason })}
        onCancel={() => setRejectTarget(null)}
        loading={rejectTarget !== null && isReviewing(rejectTarget, 'reject')}
      />

      {receiptUrl && (
        <ReceiptViewerModal url={receiptUrl} onClose={() => setReceiptUrl(null)} />
      )}
    </>
  );
}

// ── Members Tab ───────────────────────────────────────────────────────────────

function MembersTab({
  members,
  groupId,
  isAdmin,
  removals,
  payments,
  activeCycle,
  currentUserId,
  adminId,
  subAdminId,
}: {
  members: Membership[];
  groupId: number;
  isAdmin: boolean;
  removals: RemovalProposal[];
  payments: Payment[];
  activeCycle: Cycle | undefined;
  currentUserId?: number;
  adminId: number;
  subAdminId: number | null;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [memberSubTab, setMemberSubTab] = useState<'approved' | 'pending'>('approved');
  const [proposePendingId, setProposePendingId] = useState<number | null>(null);
  const [proposePendingName, setProposePendingName] = useState('');
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);

  const approveMemberMutation = useMutation({
    mutationFn: ({ membershipId, action }: { membershipId: number; action: 'approve' | 'reject' }) =>
      api.patch(`/groups/${groupId}/members/${membershipId}/`, { action }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group-members', String(groupId)] });
      qc.invalidateQueries({ queryKey: ['ajo-group', String(groupId)] });
      // Approving assigns a new collection_slot — the Collection Order tab
      // reads a separate cached query and was going stale silently.
      qc.invalidateQueries({ queryKey: ['ajo-group-collection-order', String(groupId)] });
    },
  });

  const proposeRemovalMutation = useMutation({
    mutationFn: (membershipId: number) =>
      api.post(`/groups/${groupId}/members/${membershipId}/propose-removal/`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group-removals', String(groupId)] });
    },
  });

  const voteMutation = useMutation({
    mutationFn: ({ proposalId, approved }: { proposalId: number; approved: boolean }) =>
      api.post<RemovalProposal>(`/groups/${groupId}/removals/${proposalId}/vote/`, { approved }),
    onSuccess: (response) => {
      qc.invalidateQueries({ queryKey: ['ajo-group-removals', String(groupId)] });
      // A passing vote actually removes the member — the members list,
      // group member_count, and collection order all need to refresh too,
      // not just the removals list itself.
      if (response.data.status === 'passed') {
        qc.invalidateQueries({ queryKey: ['ajo-group-members', String(groupId)] });
        qc.invalidateQueries({ queryKey: ['ajo-group', String(groupId)] });
        qc.invalidateQueries({ queryKey: ['ajo-group-collection-order', String(groupId)] });
      }
    },
  });

  const leaveMutation = useMutation({
    mutationFn: () => api.post(`/groups/${groupId}/leave/`),
    onSuccess: () => {
      // Refresh this group's own cached views too — e.g. if navigation is
      // interrupted, or the cache is later revisited via back-navigation.
      qc.invalidateQueries({ queryKey: ['ajo-group', String(groupId)] });
      qc.invalidateQueries({ queryKey: ['ajo-group-members', String(groupId)] });
      qc.invalidateQueries({ queryKey: ['ajo-group-collection-order', String(groupId)] });
      qc.invalidateQueries({ queryKey: ['ajo-groups'] });
      navigate('/ajo');
    },
  });

  const approvedMembers = members.filter((m) => m.status === 'approved');
  const pendingMembers = members.filter((m) => m.status === 'pending');
  const pendingRemovals = removals.filter((r) => r.status === 'pending');

  const approvedCols: Column<Record<string, unknown>>[] = [
    {
      key: 'user_name',
      header: t('groupDetail.membersTab.headers.name'),
      render: (_, row) => {
        const u = row.user as UserSnap;
        return (
          <span className="inline-flex items-center gap-1.5">
            {fullName(u)}
            {u.id === adminId && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-(--primary-tint) text-(--primary-dark)">
                {t('groupDetail.membersTab.adminBadge')}
              </span>
            )}
            {u.id === subAdminId && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-700">
                {t('groupDetail.membersTab.subAdminBadge')}
              </span>
            )}
          </span>
        );
      },
    },
    { key: 'total_approved', header: t('groupDetail.membersTab.headers.totalSaved'), render: (v) => formatCurrency(v as string) },
    {
      key: 'consecutive_default_streak',
      header: t('groupDetail.membersTab.headers.streak'),
      render: (v) => {
        const streak = v as number;
        if (!streak) return <span className="text-xs text-(--text-muted)">—</span>;
        return (
          <span className={clsx(
            'inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold',
            streak >= 3 ? 'bg-red-100 text-red-600' : 'bg-yellow-100 text-yellow-700',
          )}>
            {t('groupDetail.membersTab.streakSuffix', { count: streak })}
          </span>
        );
      },
    },
    {
      key: 'joined_at',
      header: t('groupDetail.membersTab.headers.joined'),
      render: (v) => {
        if (!v) return '—';
        try { return format(new Date(v as string), 'dd MMM yyyy'); } catch { return v as string; }
      },
    },
    {
      key: 'user',
      header: t('groupDetail.membersTab.headers.thisCycle'),
      render: (userSnap) => {
        if (!activeCycle) return <span className="text-xs text-(--text-muted)">{t('groupDetail.membersTab.noCycle')}</span>;
        const userId = (userSnap as UserSnap).id;
        const pay = payments.find(
          (p) => p.submitted_by.id === userId && p.cycle_number === activeCycle.cycle_number,
        );
        if (!pay) {
          return (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-600">
              {t('groupDetail.membersTab.notPaid')}
            </span>
          );
        }
        if (pay.status === 'approved') {
          return (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-700">
              {t('groupDetail.membersTab.approved')}
            </span>
          );
        }
        if (pay.status === 'pending') {
          return (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-700">
              {t('groupDetail.membersTab.pending')}
            </span>
          );
        }
        return <StatusBadge value={pay.status} />;
      },
    },
    { key: 'status', header: t('groupDetail.membersTab.headers.memberStatus'), render: (v) => <StatusBadge value={v as string} /> },
    ...(isAdmin
      ? [{
          key: 'id',
          header: t('groupDetail.membersTab.headers.action'),
          render: (id: unknown, row: Record<string, unknown>) => (
            <button
              type="button"
              onClick={() => {
                setProposePendingId(id as number);
                setProposePendingName(fullName((row as unknown as Membership).user));
              }}
              disabled={proposeRemovalMutation.isPending}
              className="px-2.5 py-1 rounded-md bg-red-50 text-red-600 text-xs font-semibold hover:bg-red-100 disabled:opacity-50 transition-colors"
            >
              {t('groupDetail.membersTab.proposeRemoval')}
            </button>
          ),
        } as Column<Record<string, unknown>>]
      : []),
  ];

  const pendingCols: Column<Record<string, unknown>>[] = [
    { key: 'user_name', header: t('groupDetail.membersTab.headers.name'), render: (_, row) => fullName(row.user as UserSnap) },
    {
      key: 'joined_at',
      header: t('groupDetail.membersTab.headers.requested'),
      render: (v) => {
        if (!v) return '—';
        try { return format(new Date(v as string), 'dd MMM yyyy'); } catch { return v as string; }
      },
    },
    {
      key: 'id',
      header: t('groupDetail.membersTab.headers.actions'),
      render: (id: unknown) => (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => approveMemberMutation.mutate({ membershipId: id as number, action: 'approve' })}
            disabled={approveMemberMutation.isPending}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-green-100 text-green-700 text-xs font-semibold hover:bg-green-200 disabled:opacity-50 transition-colors"
          >
            <CheckCircleIcon className="h-3.5 w-3.5" /> {t('groupDetail.membersTab.approve')}
          </button>
          <button
            type="button"
            onClick={() => approveMemberMutation.mutate({ membershipId: id as number, action: 'reject' })}
            disabled={approveMemberMutation.isPending}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-red-100 text-red-600 text-xs font-semibold hover:bg-red-200 disabled:opacity-50 transition-colors"
          >
            <XCircleIcon className="h-3.5 w-3.5" /> {t('groupDetail.membersTab.reject')}
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      {/* Sub-tabs */}
      <div className="flex gap-1 border-b border-(--border)">
        <button
          type="button"
          onClick={() => setMemberSubTab('approved')}
          className={clsx(
            'px-4 py-2 text-sm font-medium transition-colors',
            memberSubTab === 'approved'
              ? 'border-b-2 border-(--primary) text-(--primary)'
              : 'text-(--text-secondary) hover:text-(--text-primary)',
          )}
        >
          {t('groupDetail.membersTab.subTabApproved')}
          <span className="ml-1.5 text-xs text-(--text-muted)">{approvedMembers.length}</span>
        </button>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setMemberSubTab('pending')}
            className={clsx(
              'px-4 py-2 text-sm font-medium transition-colors',
              memberSubTab === 'pending'
                ? 'border-b-2 border-(--primary) text-(--primary)'
                : 'text-(--text-secondary) hover:text-(--text-primary)',
            )}
          >
            {t('groupDetail.membersTab.subTabPending')}
            {pendingMembers.length > 0 && (
              <span className="ml-1.5 text-xs bg-(--primary-light)/30 text-(--primary) rounded-full px-1.5 py-0.5">
                {pendingMembers.length}
              </span>
            )}
          </button>
        )}
      </div>

      {memberSubTab === 'approved' && (
        <Table
          columns={approvedCols}
          data={approvedMembers as unknown as Record<string, unknown>[]}
          emptyMessage={t('groupDetail.membersTab.noApprovedMembers')}
        />
      )}

      {memberSubTab === 'pending' && isAdmin && (
        <Table
          columns={pendingCols}
          data={pendingMembers as unknown as Record<string, unknown>[]}
          emptyMessage={t('groupDetail.membersTab.noPendingRequests')}
        />
      )}

      {/* Propose removal confirm dialog */}
      <Modal
        open={proposePendingId !== null}
        onClose={() => { setProposePendingId(null); setProposePendingName(''); }}
        title={t('groupDetail.membersTab.proposeRemovalModal.title')}
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-sm text-(--text-secondary)">
            {t('groupDetail.membersTab.proposeRemovalModal.confirmText', { name: proposePendingName })}
          </p>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => { setProposePendingId(null); setProposePendingName(''); }}
              className={cancelBtn}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={proposeRemovalMutation.isPending}
              onClick={() => {
                proposeRemovalMutation.mutate(proposePendingId!, {
                  onSuccess: () => { setProposePendingId(null); setProposePendingName(''); },
                });
              }}
              className="flex-1 rounded-lg bg-red-600 text-white py-2 text-sm font-semibold hover:bg-red-700 hover:shadow-md shadow-sm disabled:opacity-50 transition-all duration-150 active:scale-[0.97] disabled:active:scale-100"
            >
              {proposeRemovalMutation.isPending ? t('groupDetail.membersTab.proposeRemovalModal.proposing') : t('groupDetail.membersTab.proposeRemovalModal.yesPropose')}
            </button>
          </div>
        </div>
      </Modal>

      {/* Removal proposals */}
      {pendingRemovals.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-(--text-secondary)">{t('groupDetail.membersTab.removalProposalsTitle')}</h3>
          {pendingRemovals.map((proposal) => (
            <div
              key={proposal.id}
              className="rounded-xl border border-(--border) p-4 space-y-3"
            >
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-(--text-primary)">{proposal.target_name}</p>
                  <p className="text-xs text-(--text-secondary) mt-0.5">
                    {t('groupDetail.membersTab.voteCounts', { yes: proposal.yes_count, no: proposal.no_count, eligible: proposal.eligible_count })}
                  </p>
                </div>

                <div className="flex gap-2">
                  {proposal.target_user_id === currentUserId ? (
                    <span className="text-xs text-(--text-muted) italic">{t('groupDetail.membersTab.cannotVoteOwnRemoval')}</span>
                  ) : proposal.current_user_vote === null ? (
                    <>
                      <button
                        type="button"
                        onClick={() => voteMutation.mutate({ proposalId: proposal.id, approved: true })}
                        disabled={voteMutation.isPending}
                        className="px-3 py-1.5 rounded-lg bg-red-100 text-red-600 text-xs font-semibold hover:bg-red-200 disabled:opacity-50 transition-colors"
                      >
                        {t('groupDetail.membersTab.voteToRemove')}
                      </button>
                      <button
                        type="button"
                        onClick={() => voteMutation.mutate({ proposalId: proposal.id, approved: false })}
                        disabled={voteMutation.isPending}
                        className="px-3 py-1.5 rounded-lg bg-(--bg) text-(--text-secondary) text-xs font-semibold hover:bg-(--primary-tint)/50 disabled:opacity-50 transition-colors"
                      >
                        {t('groupDetail.membersTab.voteToKeep')}
                      </button>
                    </>
                  ) : (
                    <span className={clsx(
                      'text-xs font-semibold px-3 py-1.5 rounded-lg',
                      proposal.current_user_vote ? 'bg-red-50 text-red-600' : 'bg-(--bg) text-(--text-secondary)',
                    )}>
                      {proposal.current_user_vote ? t('groupDetail.membersTab.youVotedRemove') : t('groupDetail.membersTab.youVotedKeep')}
                    </span>
                  )}
                </div>
              </div>

              {/* Vote progress bar */}
              {proposal.eligible_count > 0 && (
                <div>
                  <div className="h-2 bg-(--bg) rounded-full overflow-hidden">
                    <div
                      className="h-2 bg-(--primary) rounded-full transition-all"
                      style={{ width: `${Math.round((proposal.yes_count / proposal.eligible_count) * 100)}%` }}
                    />
                  </div>
                  <p className="text-xs text-(--text-muted) mt-1">
                    {t('groupDetail.membersTab.inFavourHint', { percent: Math.round((proposal.yes_count / proposal.eligible_count) * 100) })}
                  </p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Leave group (non-admin members only) */}
      {!isAdmin && currentUserId && (
        <div className="pt-2 border-t border-(--border)">
          <button
            type="button"
            onClick={() => setShowLeaveConfirm(true)}
            className="inline-flex items-center gap-2 text-sm text-red-600 font-semibold hover:underline"
          >
            <ArrowRightStartOnRectangleIcon className="h-4 w-4" />
            {t('groupDetail.membersTab.leaveGroup')}
          </button>
        </div>
      )}

      {/* Leave group confirm */}
      <Modal open={showLeaveConfirm} onClose={() => setShowLeaveConfirm(false)} title={t('groupDetail.membersTab.leaveModal.title')} size="sm">
        <div className="space-y-4">
          <p className="text-sm text-(--text-secondary)">
            {t('groupDetail.membersTab.leaveModal.confirmText')}
          </p>
          {leaveMutation.isError && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {(leaveMutation.error as any)?.response?.data?.detail ?? t('groupDetail.membersTab.leaveModal.failedLeave')}
            </p>
          )}
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => setShowLeaveConfirm(false)}
              className={cancelBtn}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={leaveMutation.isPending}
              onClick={() => leaveMutation.mutate()}
              className="flex-1 rounded-lg bg-red-600 text-white py-2 text-sm font-semibold hover:bg-red-700 hover:shadow-md shadow-sm disabled:opacity-50 transition-all duration-150 active:scale-[0.97] disabled:active:scale-100"
            >
              {leaveMutation.isPending ? t('groupDetail.membersTab.leaveModal.leaving') : t('groupDetail.membersTab.leaveModal.yesLeave')}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ── Cycles Tab ────────────────────────────────────────────────────────────────

function CyclesTab({
  cycles,
  groupId,
  isAdmin,
}: {
  cycles: Cycle[];
  groupId: number;
  isAdmin: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [showStartCycle, setShowStartCycle] = useState(false);
  const [expandedDefaulters, setExpandedDefaulters] = useState<Record<number, boolean>>({});
  const [defaulterData, setDefaulterData] = useState<Record<number, DefaultersResponse | string>>({});
  const [cycleErrors, setCycleErrors] = useState<Record<number, string>>({});

  function extractErrorMessage(e: any): string {
    const d = e.response?.data;
    if (d?.detail) return d.detail;
    const first = Object.values(d ?? {})[0];
    return Array.isArray(first) ? (first as string[])[0] : String(first ?? t('groupDetail.startCycleModal.errors.somethingWrong'));
  }

  const closeCycleMutation = useMutation({
    mutationFn: (cycleId: number) =>
      api.post(`/groups/${groupId}/cycles/${cycleId}/close/`),
    onSuccess: (_data, cycleId) => {
      setCycleErrors((prev) => ({ ...prev, [cycleId]: '' }));
      qc.invalidateQueries({ queryKey: ['ajo-group-cycles', String(groupId)] });
    },
    onError: (e: any, cycleId) => {
      setCycleErrors((prev) => ({ ...prev, [cycleId]: extractErrorMessage(e) }));
    },
  });

  const requestForceCloseMutation = useMutation({
    mutationFn: (cycleId: number) =>
      api.post(`/groups/${groupId}/cycles/${cycleId}/request-early-close/`),
    onSuccess: (_data, cycleId) => {
      setCycleErrors((prev) => ({ ...prev, [cycleId]: '' }));
      qc.invalidateQueries({ queryKey: ['ajo-group-cycles', String(groupId)] });
    },
    onError: (e: any, cycleId) => {
      setCycleErrors((prev) => ({ ...prev, [cycleId]: extractErrorMessage(e) }));
    },
  });

  const acceptForceCloseMutation = useMutation({
    mutationFn: (cycleId: number) =>
      api.post(`/groups/${groupId}/cycles/${cycleId}/accept-early-close/`),
    onSuccess: (_data, cycleId) => {
      setCycleErrors((prev) => ({ ...prev, [cycleId]: '' }));
      qc.invalidateQueries({ queryKey: ['ajo-group-cycles', String(groupId)] });
    },
    onError: (e: any, cycleId) => {
      setCycleErrors((prev) => ({ ...prev, [cycleId]: extractErrorMessage(e) }));
    },
  });

  async function toggleDefaulters(cycleId: number) {
    const isOpen = expandedDefaulters[cycleId];
    setExpandedDefaulters((prev) => ({ ...prev, [cycleId]: !isOpen }));
    if (!isOpen && !defaulterData[cycleId]) {
      try {
        const res = await api.get<DefaultersResponse>(`/groups/${groupId}/cycles/${cycleId}/defaulters/`);
        setDefaulterData((prev) => ({ ...prev, [cycleId]: res.data }));
      } catch {
        setDefaulterData((prev) => ({ ...prev, [cycleId]: t('groupDetail.cyclesTab.failedLoadDefaulters') }));
      }
    }
  }

  return (
    <div className="space-y-4">
      {isAdmin && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setShowStartCycle(true)}
            className={`inline-flex items-center gap-2 ${orangeBtn}`}
          >
            <PlusIcon className="h-4 w-4" />
            {t('groupDetail.cyclesTab.startNewCycle')}
          </button>
        </div>
      )}

      {cycles.length === 0 ? (
        <p className="text-sm text-(--text-secondary) text-center py-8">{t('groupDetail.cyclesTab.noCyclesYet')}</p>
      ) : (
        <div className="space-y-3">
          {cycles.map((cycle) => (
            <div key={cycle.id} className="rounded-xl border border-(--border) overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4">
                <div className="flex items-center gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-(--text-primary)">{t('groupDetail.cyclesTab.cycleNumber', { number: cycle.cycle_number })}</p>
                      <span className="text-xs font-medium text-(--text-muted) bg-(--bg) rounded-full px-2 py-0.5">
                        {t('groupDetail.cyclesTab.roundNumber', { number: cycle.round_number })}
                      </span>
                    </div>
                    <p className="text-xs text-(--text-secondary) mt-0.5">
                      {format(new Date(cycle.start_date), 'dd MMM yyyy')} —{' '}
                      {format(new Date(cycle.end_date), 'dd MMM yyyy')}
                    </p>
                    {cycle.status === 'active' && (
                      <p className={clsx('text-xs font-semibold mt-0.5', cycle.is_over ? 'text-red-600' : 'text-(--primary)')}>
                        {computeStartLabel(cycle, t as unknown as TFn) ?? computePeriodLabel(cycle, t as unknown as TFn)}
                      </p>
                    )}
                    {cycle.force_close_requested && (
                      <p className="mt-1 text-xs text-(--primary) flex items-center gap-1">
                        <ClockIcon className="h-3 w-3" />
                        {t('groupDetail.cyclesTab.earlyCloseProgress', { accepted: cycle.force_close_acceptor_count, total: cycle.total_member_count })}
                      </p>
                    )}
                  </div>
                  <StatusBadge value={cycle.status} />
                  <span className="text-xs text-(--text-muted)">{t('ajoGroups.memberCount', { count: cycle.total_member_count })}</span>
                </div>

                <div className="flex gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => toggleDefaulters(cycle.id)}
                    className="px-3 py-1.5 rounded-lg surface-soft-sm surface-soft-interactive text-(--text-secondary) text-xs font-semibold hover:bg-(--primary-tint)/30"
                  >
                    {expandedDefaulters[cycle.id] ? t('groupDetail.cyclesTab.hideDefaulters') : t('groupDetail.cyclesTab.defaulters')}
                  </button>

                  {/* Normal close — all members have paid */}
                  {isAdmin && cycle.status === 'active' && cycle.can_normal_close && (
                    <button
                      type="button"
                      onClick={() => closeCycleMutation.mutate(cycle.id)}
                      disabled={closeCycleMutation.isPending}
                      className="px-3 py-1.5 rounded-lg bg-red-100 text-red-600 text-xs font-semibold hover:bg-red-200 disabled:opacity-50 transition-colors"
                    >
                      {closeCycleMutation.isPending ? t('groupDetail.cyclesTab.closing') : t('groupDetail.cyclesTab.closeCycle')}
                    </button>
                  )}

                  {/* Request early close — not all paid yet */}
                  {isAdmin && cycle.status === 'active' && !cycle.can_normal_close && !cycle.force_close_requested && (
                    <button
                      type="button"
                      onClick={() => requestForceCloseMutation.mutate(cycle.id)}
                      disabled={requestForceCloseMutation.isPending}
                      className="px-3 py-1.5 rounded-lg bg-(--primary-light)/30 text-(--primary) text-xs font-semibold hover:bg-(--primary)/30 disabled:opacity-50 transition-colors"
                    >
                      {requestForceCloseMutation.isPending ? t('groupDetail.cyclesTab.requesting') : t('groupDetail.cyclesTab.requestEarlyClose')}
                    </button>
                  )}

                  {/* Accept early close — all members can accept, once each */}
                  {cycle.status === 'active' && cycle.force_close_requested && cycle.has_accepted_force_close && (
                    <span className="px-3 py-1.5 rounded-lg bg-green-100 text-green-700 text-xs font-semibold inline-flex items-center gap-1">
                      <CheckCircleIcon className="h-3.5 w-3.5" />
                      {t('groupDetail.cyclesTab.youAcceptedEarlyClose')}
                    </span>
                  )}
                  {cycle.status === 'active' && cycle.force_close_requested && !cycle.has_accepted_force_close && (
                    <button
                      type="button"
                      onClick={() => acceptForceCloseMutation.mutate(cycle.id)}
                      disabled={acceptForceCloseMutation.isPending}
                      className="px-3 py-1.5 rounded-lg bg-(--primary-light)/30 text-(--primary) text-xs font-semibold hover:bg-(--primary)/30 disabled:opacity-50 transition-colors"
                    >
                      {acceptForceCloseMutation.isPending ? t('groupDetail.cyclesTab.accepting') : t('groupDetail.cyclesTab.acceptEarlyClose')}
                    </button>
                  )}
                </div>
              </div>

              {cycleErrors[cycle.id] && (
                <p className="px-4 pb-3 -mt-1 text-xs text-red-600">{cycleErrors[cycle.id]}</p>
              )}

              {expandedDefaulters[cycle.id] && (
                <div className="border-t border-(--border) bg-(--bg) px-4 py-3">
                  {!defaulterData[cycle.id] ? (
                    <p className="text-xs text-(--text-muted) animate-pulse">{t('groupDetail.cyclesTab.loadingDefaulters')}</p>
                  ) : typeof defaulterData[cycle.id] === 'string' ? (
                    <p className="text-xs text-red-500">{defaulterData[cycle.id] as string}</p>
                  ) : (defaulterData[cycle.id] as DefaultersResponse).grace_period_active ? (
                    <p className="text-xs text-(--text-secondary)">
                      {t('groupDetail.cyclesTab.gracePeriodActive', { date: format(new Date((defaulterData[cycle.id] as DefaultersResponse).visible_from), 'dd MMM yyyy') })}
                    </p>
                  ) : (defaulterData[cycle.id] as DefaultersResponse).defaulters.length === 0 ? (
                    <p className="text-xs text-(--text-secondary)">{t('groupDetail.cyclesTab.noDefaultersThisCycle')}</p>
                  ) : (
                    <ul className="space-y-1">
                      {(defaulterData[cycle.id] as DefaultersResponse).defaulters.map((d) => (
                        <li key={d.id} className="text-xs text-(--text-secondary)">
                          {d.user.first_name} {d.user.last_name}{' '}
                          <span className="text-(--primary)">{t('groupDetail.cyclesTab.paidAmount', { amount: formatCurrency(d.total_approved) })}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <StartCycleModal open={showStartCycle} groupId={groupId} onClose={() => setShowStartCycle(false)} />
    </div>
  );
}

// ── Collection Order Tab ──────────────────────────────────────────────────────

function CollectionOrderTab({
  groupId,
  isAdmin,
  active,
  activeCycleSlot,
}: {
  groupId: number;
  isAdmin: boolean;
  active: boolean;
  activeCycleSlot?: number;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery<CollectionOrderEntry[]>({
    queryKey: ['ajo-group-collection-order', String(groupId)],
    queryFn: () => api.get(`/groups/${groupId}/collection-order/`).then((r) => r.data),
    enabled: active,
  });

  const [localOrder, setLocalOrder] = useState<CollectionOrderEntry[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [saveErr, setSaveErr] = useState('');

  useEffect(() => {
    if (data) {
      setLocalOrder([...data].sort((a, b) => a.collection_slot - b.collection_slot));
      setIsDirty(false);
      setSaveErr('');
    }
  }, [data]);

  // The cycle's own slot_number (server-computed, wraps back to 1 once a
  // full Round completes) — not re-derived from cycle_number here, since
  // cycle_number never resets and a local modulo would need to know the
  // member count *at the time the cycle was created*, not now.
  const effectiveSlot = activeCycleSlot ?? null;

  const saveMutation = useMutation({
    mutationFn: () =>
      api.patch(`/groups/${groupId}/collection-order/`, { order: localOrder.map((e) => e.id) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group-collection-order', String(groupId)] });
    },
    onError: (e: any) => {
      setSaveErr(e.response?.data?.detail ?? t('groupDetail.collectionOrderTab.failedSave'));
    },
  });

  function moveUp(index: number) {
    if (index === 0) return;
    setLocalOrder((prev) => {
      const next = [...prev];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      return next;
    });
    setIsDirty(true);
  }

  function moveDown(index: number) {
    if (index === localOrder.length - 1) return;
    setLocalOrder((prev) => {
      const next = [...prev];
      [next[index], next[index + 1]] = [next[index + 1], next[index]];
      return next;
    });
    setIsDirty(true);
  }

  function shuffle() {
    setLocalOrder((prev) => {
      const next = [...prev];
      for (let i = next.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [next[i], next[j]] = [next[j], next[i]];
      }
      return next;
    });
    setIsDirty(true);
  }

  if (!active) return null;
  if (isLoading) return <p className="text-sm text-(--text-muted) animate-pulse">{t('groupDetail.collectionOrderTab.loading')}</p>;
  if (error) return <p className="text-sm text-red-500">{t('groupDetail.collectionOrderTab.failedLoad')}</p>;
  if (!data || data.length === 0) return <p className="text-sm text-(--text-secondary) text-center py-8">{t('groupDetail.collectionOrderTab.noneSet')}</p>;

  return (
    <div className="space-y-4">
      {isAdmin && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-(--text-secondary)">{t('groupDetail.collectionOrderTab.dragHint')}</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={shuffle}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg surface-soft-sm surface-soft-interactive text-(--text-secondary) text-sm font-semibold hover:bg-(--primary-tint)/30"
            >
              <ArrowPathIcon className="h-4 w-4" />
              {t('groupDetail.collectionOrderTab.shuffle')}
            </button>
            <button
              type="button"
              onClick={() => saveMutation.mutate()}
              disabled={!isDirty || saveMutation.isPending}
              className={clsx(
                'inline-flex items-center px-3 py-1.5 rounded-lg text-sm font-semibold transition-colors',
                isDirty
                  ? 'bg-(--accent) text-white hover:bg-(--accent-dark) disabled:opacity-50'
                  : 'bg-(--bg) text-(--text-muted) cursor-not-allowed',
              )}
            >
              {saveMutation.isPending ? t('groupDetail.collectionOrderTab.saving') : t('groupDetail.collectionOrderTab.saveOrder')}
            </button>
          </div>
        </div>
      )}

      {saveErr && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">{saveErr}</p>
      )}

      <ol className="space-y-2">
        {localOrder.map((entry, index) => (
          (() => {
            const isCurrent = effectiveSlot != null && entry.collection_slot === effectiveSlot;
            return (
              <li
                key={entry.id}
                className={clsx(
                  'flex items-center gap-3 rounded-lg border px-4 py-3',
                  isCurrent
                    ? 'bg-(--primary-tint) border-(--primary)/30'
                    : 'border-(--border) bg-(--surface)',
                )}
              >
                <span className={clsx('text-sm font-bold w-6 text-right shrink-0', isCurrent ? 'text-(--primary)' : 'text-(--text-muted)')}>
                  {index + 1}
                </span>
                {isCurrent && <TrophyIcon className="h-4 w-4 text-(--primary) shrink-0" />}
                <span className={clsx('text-sm font-medium flex-1', isCurrent ? 'text-(--primary-dark) font-semibold' : 'text-(--text-secondary)')}>{entry.full_name}</span>
                {isCurrent && (
                  <span className="text-xs font-semibold bg-(--primary-light)/30 text-(--primary) rounded-full px-2 py-0.5">{t('groupDetail.collectionOrderTab.now')}</span>
                )}
                {isAdmin && (
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => moveUp(index)}
                      disabled={index === 0}
                      className="p-1 rounded text-(--text-muted) hover:text-(--text-primary) hover:bg-(--primary-tint)/30 disabled:opacity-30 transition-colors"
                      title={t('groupDetail.collectionOrderTab.moveUp')}
                      aria-label={t('groupDetail.collectionOrderTab.moveUpA11y', { name: entry.full_name })}
                    >
                      <ChevronUpIcon className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveDown(index)}
                      disabled={index === localOrder.length - 1}
                      className="p-1 rounded text-(--text-muted) hover:text-(--text-primary) hover:bg-(--primary-tint)/30 disabled:opacity-30 transition-colors"
                      title={t('groupDetail.collectionOrderTab.moveDown')}
                      aria-label={t('groupDetail.collectionOrderTab.moveDownA11y', { name: entry.full_name })}
                    >
                      <ChevronDownIcon className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </li>
            );
          })()
        ))}
      </ol>
    </div>
  );
}

// ── History Tab ───────────────────────────────────────────────────────────────

function HistoryTab({
  groupId,
  cycles,
  payments,
  active,
}: {
  groupId: number;
  cycles: Cycle[];
  payments: Payment[];
  active: boolean;
}) {
  const { t } = useTranslation();
  const { data: collectionOrder = [] } = useQuery<CollectionOrderEntry[]>({
    queryKey: ['ajo-group-collection-order', String(groupId)],
    queryFn: () => api.get(`/groups/${groupId}/collection-order/`).then((r) => r.data),
    enabled: active,
  });

  const closedCycles = [...cycles]
    .filter((c) => c.status === 'closed')
    .sort((a, b) => b.cycle_number - a.cycle_number);

  if (closedCycles.length === 0) {
    return (
      <p className="text-sm text-(--text-secondary) text-center py-8">
        {t('groupDetail.historyTab.noCompletedCycles')}
      </p>
    );
  }

  const sortedOrder = [...collectionOrder].sort((a, b) => a.collection_slot - b.collection_slot);

  return (
    <div className="space-y-3">
      {closedCycles.map((cycle) => {
        // Prefer the collector snapshotted server-side when the cycle was
        // created — the live collection order can be reordered/shuffled
        // after the fact, which would otherwise silently rewrite history to
        // show whoever holds that slot *now*. Only cycles created before
        // this snapshot existed (collector_name null) fall back to matching
        // slot_number against the current order.
        const recipientName = cycle.collector_name
          ?? sortedOrder.find((s) => s.collection_slot === cycle.slot_number)?.full_name;
        const approvedPays = payments.filter((p) => p.cycle_number === cycle.cycle_number && p.status === 'approved');
        const pot = approvedPays.reduce((sum, p) => sum + Number(p.amount_entered), 0);
        const paidCount = approvedPays.length;

        return (
          <div key={cycle.id} className="rounded-xl border border-(--border) p-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="h-9 w-9 rounded-full bg-(--primary-light)/30 flex items-center justify-center shrink-0">
                  <TrophyIcon className="h-4 w-4 text-(--primary)" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-(--text-primary)">
                    {t('groupDetail.cyclesTab.cycleNumber', { number: cycle.cycle_number })} <span className="text-(--text-muted) font-normal">{t('groupDetail.historyTab.roundSuffix', { number: cycle.round_number })}</span>
                  </p>
                  <p className="text-xs text-(--text-secondary) mt-0.5">
                    {format(new Date(cycle.start_date), 'dd MMM yyyy')} —{' '}
                    {format(new Date(cycle.end_date), 'dd MMM yyyy')}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                {recipientName && (
                  <div>
                    <p className="text-xs text-(--text-secondary)">{t('groupDetail.historyTab.recipient')}</p>
                    <p className="text-sm font-semibold text-(--text-primary)">{recipientName}</p>
                  </div>
                )}
                <div>
                  <p className="text-xs text-(--text-secondary)">{t('groupDetail.historyTab.membersPaid')}</p>
                  <p className="text-sm font-semibold text-(--text-primary)">{paidCount}</p>
                </div>
                <div>
                  <p className="text-xs text-(--text-secondary)">{t('groupDetail.historyTab.totalCollected')}</p>
                  <p className="text-sm font-semibold text-green-700">{formatCurrency(pot)}</p>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Audit Log Tab (admin-only) ────────────────────────────────────────────────

interface AuditLogEntry {
  id: number;
  action: string;
  action_display: string;
  actor: { first_name: string; last_name: string; email: string } | null;
  extra_data: Record<string, unknown>;
  timestamp: string;
}

interface PaginatedAuditLog {
  count: number;
  results: AuditLogEntry[];
}

function summarizeExtraData(data: Record<string, unknown>): string {
  const skip = new Set(['group_name']); // already shown by context, redundant here
  const parts = Object.entries(data)
    .filter(([k, v]) => !skip.has(k) && v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`);
  return parts.join(', ') || '—';
}

function AuditLogTab({ groupId, active }: { groupId: number; active: boolean }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);

  const { data, isLoading } = useQuery<PaginatedAuditLog>({
    queryKey: ['ajo-group-audit-log', String(groupId), page],
    queryFn: () => api.get(`/groups/${groupId}/audit-log/?page=${page}`).then((r) => r.data),
    enabled: active,
  });

  const entries = data?.results ?? [];
  const totalCount = data?.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / 20));

  const cols: Column<Record<string, unknown>>[] = [
    { key: 'action_display', header: t('groupDetail.auditTab.headers.action'), render: (v) => String(v ?? '—') },
    {
      key: 'actor',
      header: t('groupDetail.auditTab.headers.by'),
      render: (v) => v ? fullName(v as UserSnap) : <span className="text-(--text-muted)">{t('groupDetail.auditTab.system')}</span>,
    },
    {
      key: 'extra_data',
      header: t('groupDetail.auditTab.headers.details'),
      render: (v) => (
        <span className="text-xs text-(--text-secondary)">{summarizeExtraData(v as Record<string, unknown>)}</span>
      ),
    },
    {
      key: 'timestamp',
      header: t('groupDetail.auditTab.headers.when'),
      render: (v) => {
        try { return format(new Date(v as string), 'dd MMM yyyy, HH:mm'); } catch { return v as string; }
      },
    },
  ];

  return (
    <>
      <p className="text-xs text-(--text-muted) mb-3">
        {t('groupDetail.auditTab.description')}
      </p>
      <Table
        columns={cols}
        data={entries as unknown as Record<string, unknown>[]}
        loading={isLoading}
        emptyMessage={t('groupDetail.auditTab.noActivity')}
      />
      {totalPages > 1 && (
        <div className="flex items-center justify-between mt-4 gap-3 flex-wrap">
          <p className="text-xs text-(--text-muted)">
            {t('pagination.showing', { start: (page - 1) * 20 + 1, end: Math.min(page * 20, totalCount), total: totalCount })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-(--bg) text-(--text-secondary) disabled:opacity-40 hover:bg-(--primary-tint)/50"
            >
              {t('groupDetail.auditTab.previous')}
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-(--bg) text-(--text-secondary) disabled:opacity-40 hover:bg-(--primary-tint)/50"
            >
              {t('groupDetail.auditTab.next')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

type TabKey = 'payments' | 'members' | 'cycles' | 'order' | 'history' | 'audit';

export default function AjoGroupDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { t } = useTranslation();
  const qc = useQueryClient();
  const currentUser = useAuthStore((s) => s.user);
  const [activeTab, setActiveTab] = useState<TabKey>('payments');
  const [showSubmit, setShowSubmit] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showInviteCode, setShowInviteCode] = useState(false);
  const [copied, setCopied] = useState(false);

  const [groupQ, membersQ, paymentsQ, cyclesQ] = useQueries({
    queries: [
      {
        queryKey: ['ajo-group', id],
        queryFn: () => api.get<Group>(`/groups/${id}/`).then((r) => r.data),
        enabled: !!id,
      },
      {
        queryKey: ['ajo-group-members', id],
        queryFn: () => api.get<Membership[]>(`/groups/${id}/members/`).then((r) => r.data),
        enabled: !!id,
      },
      {
        queryKey: ['ajo-group-payments', id],
        queryFn: () => api.get<Payment[]>(`/groups/${id}/payments/`).then((r) => r.data),
        enabled: !!id,
      },
      {
        queryKey: ['ajo-group-cycles', id],
        queryFn: () => api.get<Cycle[]>(`/groups/${id}/cycles/`).then((r) => r.data),
        enabled: !!id,
      },
    ],
  });

  const { data: removals = [] } = useQuery<RemovalProposal[]>({
    queryKey: ['ajo-group-removals', id],
    queryFn: () => api.get<RemovalProposal[]>(`/groups/${id}/removals/`).then((r) => r.data),
    enabled: !!id && activeTab === 'members',
  });

  // Live updates (join requests, membership decisions, payment activity) so
  // this page doesn't need a manual reload to show what just happened --
  // see useGroupSocket.ts. GroupConsumer only admits approved members/the
  // admin, so this only ever fires for someone who can act on what changed.
  useGroupSocket(id, (e) => {
    if (e.event === 'join_request' || e.event === 'membership_approved' || e.event === 'membership_rejected') {
      qc.invalidateQueries({ queryKey: ['ajo-group-members', id] });
      qc.invalidateQueries({ queryKey: ['ajo-group', id] });
    } else if (e.event === 'sub_admin_assigned') {
      qc.invalidateQueries({ queryKey: ['ajo-group', id] });
    } else {
      qc.invalidateQueries({ queryKey: ['ajo-group-payments', id] });
    }
  });

  const regenerateMutation = useMutation({
    mutationFn: () => api.post(`/groups/${id}/invite/regenerate/`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group', id] });
    },
  });

  const assignSubAdminMutation = useMutation({
    mutationFn: () => api.post(`/groups/${id}/assign-sub-admin/`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ajo-group', id] });
    },
  });

  function copyInviteCode(code: string) {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  if (groupQ.isLoading || membersQ.isLoading || paymentsQ.isLoading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-8 bg-(--border) rounded w-1/3" />
        <div className="h-36 bg-(--border) rounded-xl" />
        <div className="h-64 bg-(--border) rounded-xl" />
      </div>
    );
  }

  if (groupQ.error || !groupQ.data) {
    const code = (groupQ.error as { response?: { data?: { code?: string } } } | undefined)
      ?.response?.data?.code;
    const message =
      code === 'membership_pending' ? t('groupDetail.errors.membershipPending')
      : code === 'membership_rejected' ? t('groupDetail.errors.membershipRejected')
      : t('groupDetail.errors.failedToLoad');
    return (
      <div className="rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 px-4 py-6 text-center text-sm text-red-700 dark:text-red-400">
        {message}{' '}
        <Link to="/ajo" className="underline font-medium">{t('groupDetail.errors.goBack')}</Link>
      </div>
    );
  }

  const group    = groupQ.data;
  const members  = membersQ.data ?? [];
  const payments = paymentsQ.data ?? [];
  const cycles   = cyclesQ.data ?? [];

  const isAdmin         = currentUser?.id === group.admin.id;
  const activeCycle     = cycles.find((c) => c.status === 'active');
  const approvedMembers = members.filter((m) => m.status === 'approved');
  const pendingMembers  = members.filter((m) => m.status === 'pending');

  // A Round is a full rotation — every member has collected once. If the
  // last closed cycle was the round's last slot and no new cycle has
  // started yet, prompt the admin — they can also just start one anytime
  // from the Cycles tab regardless, this is a nudge, not a gate.
  const lastClosedCycle = [...cycles]
    .filter((c) => c.status === 'closed')
    .sort((a, b) => b.cycle_number - a.cycle_number)[0];
  const roundJustCompleted = !activeCycle && !!lastClosedCycle
    && lastClosedCycle.slot_number >= lastClosedCycle.total_member_count;

  const myActivePay = activeCycle
    ? payments.find(
        (p) => p.submitted_by.id === currentUser?.id && p.cycle_number === activeCycle.cycle_number,
      )
    : undefined;
  // The admin is auto-enrolled as an approved member on group creation and
  // contributes like everyone else (the subscription screen's own copy says
  // "collect from each of your members, including yourself") -- the backend
  // (PaymentView.post, core/views.py) never excludes the admin, it only
  // checks for approved membership. Excluding !isAdmin here was web-only;
  // mobile's equivalent screen never gated on role at all.
  const canSubmit = !!activeCycle && !myActivePay;

  // The admin can no longer review their own payment (PaymentReviewView,
  // core/views.py) -- counting it in "awaiting your review" told the admin
  // to go act on something they're not allowed to touch. Excluded here;
  // it's surfaced to the sub-admin instead, below.
  const pendingPaymentsCount = activeCycle
    ? payments.filter((p) =>
        p.cycle_number === activeCycle.cycle_number
        && p.status === 'pending'
        && p.submitted_by.id !== group?.admin.id,
      ).length
    : 0;

  const isSubAdmin = !!group?.sub_admin && currentUser?.id === group.sub_admin.id;
  const adminOwnPendingPayment = activeCycle
    ? payments.find((p) =>
        p.cycle_number === activeCycle.cycle_number
        && p.status === 'pending'
        && p.submitted_by.id === group?.admin.id,
      )
    : undefined;

  const tabs: { key: TabKey; label: string; count?: number }[] = [
    { key: 'payments', label: t('groupDetail.tabs.payments'), count: payments.length },
    { key: 'members',  label: t('groupDetail.tabs.members'),  count: approvedMembers.length },
    { key: 'cycles',   label: t('groupDetail.tabs.cycles'),   count: cycles.length },
    { key: 'order',    label: t('groupDetail.tabs.order') },
    { key: 'history',  label: t('groupDetail.tabs.history') },
    ...(isAdmin ? [{ key: 'audit' as const, label: t('groupDetail.tabs.audit') }] : []),
  ];

  return (
    <div className="space-y-6">
      {/* Back */}
      <Link to="/ajo" className="inline-flex items-center gap-1 text-sm text-(--text-secondary) hover:text-(--text-primary)">
        <ChevronLeftIcon className="h-4 w-4" />
        {t('groupDetail.main.backToGroups')}
      </Link>

      {/* Header card */}
      <div className="bg-(--surface) rounded-xl shadow-sm border border-(--border) p-6">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold text-(--text-primary)">{group.name}</h1>
              {isAdmin && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setShowInviteCode(true)}
                    title={t('groupDetail.main.inviteCode')}
                    aria-label={t('groupDetail.main.inviteCode')}
                    className="p-1.5 rounded-lg text-(--text-muted) hover:text-(--text-primary) hover:bg-(--primary-tint)/30"
                  >
                    <KeyIcon className="h-5 w-5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowSettings(true)}
                    title={t('groupDetail.main.groupSettings')}
                    aria-label={t('groupDetail.main.groupSettings')}
                    className="p-1.5 rounded-lg text-(--text-muted) hover:text-(--text-primary) hover:bg-(--primary-tint)/30"
                  >
                    <Cog6ToothIcon className="h-5 w-5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
            {group.description && (
              <p className="text-sm text-(--text-secondary) mt-1">{group.description}</p>
            )}
            {group.rules && (
              <details className="mt-2 group/rules">
                <summary className="cursor-pointer text-xs text-(--primary) font-semibold hover:underline select-none">
                  {t('groupDetail.main.viewRules')}
                </summary>
                <p className="mt-1.5 text-xs text-gray-600 bg-(--primary-tint) rounded-lg px-3 py-2 leading-relaxed whitespace-pre-line">
                  {group.rules}
                </p>
              </details>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-(--text-secondary)">
              <span className="inline-flex items-center gap-1">
                <UserGroupIcon className="h-4 w-4" />
                {t('ajoGroups.memberCount', { count: group.member_count })}
              </span>
              {(activeCycle || roundJustCompleted) && (
                <span className="inline-flex items-center gap-1.5 bg-(--primary-tint) text-(--primary-dark) text-xs font-semibold px-2.5 py-1 rounded-full">
                  <ArrowPathIcon className="h-3.5 w-3.5" />
                  {activeCycle
                    ? t('groupDetail.main.roundCycleBadge', { round: activeCycle.round_number, cycle: activeCycle.cycle_number })
                    : t('groupDetail.main.roundCompleteBadge', { round: lastClosedCycle?.round_number })}
                </span>
              )}
            </div>

          </div>

          {/* On mobile this was a small tile floating at the right edge of a
              full-width flex item, leaving a dead gap beside it -- now it's
              a full-width stat row instead (standard for a figure this
              important), reverting to the original right-aligned stack from
              sm: up where there's room for it to sit beside the title block. */}
          <div className="flex items-center gap-3 sm:flex-col sm:items-end sm:gap-2">
            <div className="flex-1 sm:flex-initial bg-(--primary-tint) rounded-lg px-5 py-3 text-center">
              <p className="text-(--primary) font-bold text-xl">{formatCurrency(group.contribution_amount)}</p>
              <p className="text-(--primary) text-xs capitalize">{group.contribution_frequency}</p>
            </div>
            {(group.is_on_trial || !group.is_subscription_active) && (
              <Link
                to={`/ajo/${id}/subscription`}
                className={clsx(
                  'text-xs rounded-full px-3 py-1 font-medium hover:opacity-80 transition-opacity',
                  group.is_on_trial
                    ? 'bg-blue-50 text-blue-600'
                    : 'bg-red-50 text-red-600',
                )}
              >
                {group.is_on_trial ? t('groupDetail.main.trialActive') : t('groupDetail.main.noSubscription')}
              </Link>
            )}
          </div>
        </div>

        {/* Stats row — capped at 3 columns even on wide screens (was 6)
            so each cell keeps real width to breathe in, grouped into two
            visual rows (people, then cycle/money figures) rather than one
            undifferentiated strip. */}
        <div className="mt-5 pt-4 border-t border-(--border) text-sm space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-4">
            <div>
              <p className="text-xs text-(--text-secondary)">{t('groupDetail.main.admin')}</p>
              <p className="font-medium text-(--text-primary) mt-1">{fullName(group.admin)}</p>
            </div>
            <div>
              <p className="text-xs text-(--text-secondary)">{t('groupDetail.main.subAdmin')}</p>
              {group.sub_admin ? (
                <p className="font-medium text-(--text-primary) mt-1">{fullName(group.sub_admin)}</p>
              ) : isAdmin ? (
                <>
                  <button
                    type="button"
                    onClick={() => assignSubAdminMutation.mutate()}
                    disabled={assignSubAdminMutation.isPending}
                    className="font-medium text-(--primary) hover:underline disabled:opacity-50 text-sm mt-1 block"
                  >
                    {assignSubAdminMutation.isPending
                      ? t('groupDetail.main.assigning')
                      : t('groupDetail.main.assignSubAdmin')}
                  </button>
                  {assignSubAdminMutation.isError && (
                    <p className="text-xs text-red-600 mt-0.5">
                      {(assignSubAdminMutation.error as { response?: { data?: { detail?: string } } })
                        ?.response?.data?.detail ?? t('groupDetail.main.assignSubAdminFailed')}
                    </p>
                  )}
                </>
              ) : (
                <p className="font-medium text-(--text-primary) mt-1">{t('groupDetail.main.notAssigned')}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-4 pt-4 border-t border-(--border)/60">
            <div>
              <p className="text-xs text-(--text-secondary)">{t('groupDetail.main.totalCycles')}</p>
              <p className="font-medium text-(--text-primary) mt-1">{cycles.length}</p>
            </div>
            <div>
              <p className="text-xs text-(--text-secondary)">{t('groupDetail.main.activeCycle')}</p>
              <p className="font-medium text-(--text-primary) mt-1">{activeCycle ? `#${activeCycle.cycle_number}` : t('groupDetail.main.none')}</p>
            </div>
            <div>
              <p className="text-xs text-(--text-secondary)">{t('groupDetail.main.thisCycleApproved')}</p>
              <p className="font-medium text-green-700 mt-1">
                {activeCycle
                  ? formatCurrency(
                      payments
                        .filter((p) => p.cycle_number === activeCycle.cycle_number && p.status === 'approved')
                        .reduce((sum, p) => sum + Number(p.amount_entered), 0),
                    )
                  : '—'}
              </p>
            </div>
            <div>
              <p className="text-xs text-(--text-secondary)">{t('groupDetail.main.allTimeApproved')}</p>
              <p className="font-medium text-(--primary) mt-1">
                {formatCurrency(
                  payments
                    .filter((p) => p.status === 'approved')
                    .reduce((sum, p) => sum + Number(p.amount_entered), 0),
                )}
              </p>
            </div>
          </div>
        </div>

        {/* Member action: submit payment */}
        {canSubmit && (
          <div className="mt-4 pt-4 border-t border-(--border)">
            <button
              type="button"
              onClick={() => setShowSubmit(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-(--accent) text-white px-5 py-2.5 text-sm font-semibold hover:bg-(--accent-dark) hover:shadow-md shadow-sm transition-all duration-150 active:scale-[0.97]"
            >
              <PlusIcon className="h-4 w-4" />
              {t('groupDetail.main.submitMyPayment')}
            </button>
          </div>
        )}

        {myActivePay && !isAdmin && (
          <div className="mt-4 pt-4 border-t border-(--border) flex items-center gap-3">
            <span className="text-sm text-(--text-secondary)">{t('groupDetail.main.yourPaymentForCycle')}</span>
            <StatusBadge value={myActivePay.status} />
            {myActivePay.status === 'rejected' && myActivePay.rejection_reason && (
              <span className="text-xs text-red-600">— {myActivePay.rejection_reason}</span>
            )}
          </div>
        )}
      </div>

      {/* Round progress */}
      <RoundProgressCard
        activeCycle={activeCycle}
        roundJustCompleted={roundJustCompleted}
        lastClosedCycle={lastClosedCycle}
      />

      {/* Pending join requests banner — admin only. Updates live off the
          already-connected group WebSocket (see useGroupSocket above), so
          a new join request shows up here the instant it happens, without
          the admin needing to dig into the Members tab's Pending sub-tab
          or reload the page. */}
      {isAdmin && pendingMembers.length > 0 && (
        <div className="flex items-center gap-3 bg-blue-50 border border-blue-200 rounded-xl px-4 py-3">
          <UserGroupIcon className="h-5 w-5 text-blue-600 shrink-0" />
          <p className="text-sm text-blue-800">
            {t('groupDetail.main.pendingJoinRequestsBanner', { count: pendingMembers.length })}{' '}
            <button
              type="button"
              onClick={() => setActiveTab('members')}
              className="underline font-semibold hover:text-blue-900"
            >
              {t('groupDetail.main.reviewNow')}
            </button>
          </p>
        </div>
      )}

      {/* Pending payments banner — admin only */}
      {isAdmin && pendingPaymentsCount > 0 && (
        <div className="flex items-center gap-3 bg-yellow-50 border border-yellow-200 rounded-xl px-4 py-3">
          <ExclamationTriangleIcon className="h-5 w-5 text-yellow-600 shrink-0" />
          <p className="text-sm text-yellow-800">
            {t('groupDetail.main.pendingPaymentsBanner', { count: pendingPaymentsCount })}{' '}
            <button
              type="button"
              onClick={() => setActiveTab('payments')}
              className="underline font-semibold hover:text-yellow-900"
            >
              {t('groupDetail.main.reviewNow')}
            </button>
          </p>
        </div>
      )}

      {/* Admin's own pending payment — sub-admin only, since the admin can't review it themselves */}
      {isSubAdmin && adminOwnPendingPayment && (
        <div className="flex items-center gap-3 bg-yellow-50 border border-yellow-200 rounded-xl px-4 py-3">
          <ExclamationTriangleIcon className="h-5 w-5 text-yellow-600 shrink-0" />
          <p className="text-sm text-yellow-800">
            {t('groupDetail.main.subAdminBanner', { name: group.admin.first_name })}{' '}
            <button
              type="button"
              onClick={() => setActiveTab('payments')}
              className="underline font-semibold hover:text-yellow-900"
            >
              {t('groupDetail.main.reviewNow')}
            </button>
          </p>
        </div>
      )}

      {/* Tabs -- flat and edge-to-edge on mobile (a "card" nested inside the
          page's own padding was eating ~100px of width on a phone before any
          content started); the boxed panel comes back from sm: up, where
          there's room for it to read as a deliberate layer. */}
      <div className="md:bg-(--surface) rounded-xl md:shadow-sm md:border md:border-(--border) overflow-hidden">
        <div className="border-b border-(--border) flex overflow-x-auto">
          {tabs.map(({ key, label, count }) => (
            <button
              key={key}
              type="button"
              onClick={() => setActiveTab(key)}
              className={clsx(
                'px-4 md:px-6 py-3 text-sm font-medium whitespace-nowrap transition-colors',
                activeTab === key
                  ? 'border-b-2 border-(--primary) text-(--primary)'
                  : 'text-(--text-secondary) hover:text-(--text-primary)',
              )}
            >
              {label}
              {count !== undefined && (
                <span className="ml-1.5 text-xs text-(--text-muted)">{count}</span>
              )}
            </button>
          ))}
        </div>

        <div className="py-4 md:p-6">
          {activeTab === 'payments' && (
            <PaymentsTab
              groupId={Number(id)}
              isAdmin={isAdmin}
              adminUserId={group.admin.id}
              subAdminUserId={group.sub_admin?.id ?? null}
            />
          )}
          {activeTab === 'members' && (
            <MembersTab
              members={members}
              groupId={Number(id)}
              isAdmin={isAdmin}
              removals={removals}
              payments={payments}
              activeCycle={activeCycle}
              currentUserId={currentUser?.id}
              adminId={group.admin.id}
              subAdminId={group.sub_admin?.id ?? null}
            />
          )}
          {activeTab === 'cycles' && (
            <CyclesTab cycles={cycles} groupId={Number(id)} isAdmin={isAdmin} />
          )}
          {activeTab === 'order' && (
            <CollectionOrderTab groupId={Number(id)} isAdmin={isAdmin} active={activeTab === 'order'} activeCycleSlot={activeCycle?.slot_number} />
          )}
          {activeTab === 'history' && (
            <HistoryTab
              groupId={Number(id)}
              cycles={cycles}
              payments={payments}
              active={activeTab === 'history'}
            />
          )}
          {activeTab === 'audit' && isAdmin && (
            <AuditLogTab groupId={Number(id)} active={activeTab === 'audit'} />
          )}
        </div>
      </div>

      {showSubmit && (
        <SubmitPaymentModal
          groupId={Number(id)}
          groupName={group.name}
          contributionAmount={group.contribution_amount}
          onClose={() => setShowSubmit(false)}
        />
      )}

      {showSettings && isAdmin && (
        <GroupSettingsModal group={group} onClose={() => setShowSettings(false)} />
      )}

      {showInviteCode && isAdmin && (
        <Modal open={showInviteCode} onClose={() => setShowInviteCode(false)} title={t('groupDetail.main.inviteCode')} size="sm">
          <div className="flex items-center gap-2">
            <span className="flex-1 min-w-0 inline-flex items-center gap-1.5 font-mono tracking-widest text-(--text-secondary) text-sm bg-(--bg) border border-(--border) rounded-lg px-3 py-2">
              <KeyIcon className="h-4 w-4 text-(--text-muted) shrink-0" />
              <span className="truncate">{group.invite_code}</span>
            </span>
            <button
              type="button"
              onClick={() => copyInviteCode(group.invite_code)}
              title={copied ? t('groupDetail.main.copied') : t('groupDetail.main.copyInviteCode')}
              aria-label={t('groupDetail.main.copyInviteCode')}
              className="shrink-0 inline-flex items-center justify-center h-10 w-10 rounded-lg surface-soft-sm surface-soft-interactive text-(--text-secondary) hover:bg-(--primary-tint)/30"
            >
              {copied
                ? <CheckCircleIcon className="h-4 w-4 text-green-600" />
                : <ClipboardDocumentIcon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => regenerateMutation.mutate()}
              disabled={regenerateMutation.isPending}
              title={t('groupDetail.main.regenerateInviteCode')}
              aria-label={t('groupDetail.main.regenerateInviteCode')}
              className="shrink-0 inline-flex items-center justify-center h-10 w-10 rounded-lg surface-soft-sm surface-soft-interactive text-(--text-secondary) hover:bg-(--primary-tint)/30 disabled:opacity-50 transition-colors"
            >
              <ArrowPathIcon className={clsx('h-4 w-4', regenerateMutation.isPending && 'animate-spin')} />
            </button>
          </div>
          <p className="text-xs text-(--text-muted) mt-3">
            {t('groupDetail.main.inviteCodeHint')}
          </p>
        </Modal>
      )}
    </div>
  );
}
