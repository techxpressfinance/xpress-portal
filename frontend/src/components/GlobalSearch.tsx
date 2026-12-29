import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { useAuth } from '../hooks/useAuth';
import EntityTypeFilter from './EntityTypeFilter';
import { DOC_TYPE_LABELS, ENTITY_TYPE_CONFIG, STATUS_BADGE, ROLE_BADGE, entityTypeFilterLabel } from '../lib/constants';
import { formatDate } from '../lib/utils';
import type { EntityTypeFilterValue, GlobalSearchResponse } from '../types';
import { BuildingOfficeIcon, DocumentTextIcon, MagnifyingGlassIcon, UserIcon, XMarkIcon } from '@heroicons/react/24/outline';

export default function GlobalSearch() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GlobalSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // Picking an entity type narrows the results to entities of that type.
  const [entityType, setEntityType] = useState<EntityTypeFilterValue>('');
  const latestSearch = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(null);

  // Backend /search is admin/broker only — don't offer the palette to other roles
  const isAdmin = user?.role === 'admin' || user?.role === 'broker';

  // Keyboard shortcut to open
  useEffect(() => {
    if (!isAdmin) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isAdmin]);

  // Focus input when opened
  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 50);
    } else {
      setQuery('');
      setResults(null);
      setSelectedIndex(0);
      setEntityType('');
    }
  }, [open]);

  // Debounced search
  const doSearch = useCallback(async (q: string, type: EntityTypeFilterValue) => {
    // A slow answer to an earlier search must not replace a newer one.
    const search = ++latestSearch.current;
    if (q.length < 2) {
      setResults(null);
      setEntityType('');
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const { data } = await api.get<GlobalSearchResponse>('/search', {
        params: type ? { q, limit: 25, entity_type: type } : { q, limit: 10 },
      });
      if (search !== latestSearch.current) return;
      setResults(type ? { ...data, applications: [], contacts: [], users: [], documents: [] } : data);
      setSelectedIndex(0);
    } catch {
      if (search === latestSearch.current) setResults(null);
    } finally {
      if (search === latestSearch.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(query, entityType), 300);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [query, entityType, doSearch]);

  const flatItems = useMemo(() => {
    const items: { type: 'application' | 'user' | 'contact' | 'organization' | 'document'; id: string; appId?: string }[] = [];
    if (results) {
      for (const app of results.applications) items.push({ type: 'application', id: app.id });
      for (const c of results.contacts ?? []) items.push({ type: 'contact', id: c.id });
      for (const o of results.organizations ?? []) items.push({ type: 'organization', id: o.id });
      for (const u of results.users) items.push({ type: 'user', id: u.id });
      for (const d of results.documents) items.push({ type: 'document', id: d.id, appId: d.application_id });
    }
    return items;
  }, [results]);

  if (!isAdmin) return null;

  const navigateTo = (path: string) => {
    setOpen(false);
    navigate(path);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, flatItems.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && flatItems[selectedIndex]) {
      e.preventDefault();
      const item = flatItems[selectedIndex];
      if (item.type === 'application') navigateTo(`/admin/applications/${item.id}`);
      else if (item.type === 'document') navigateTo(`/admin/applications/${item.appId}`);
      else if (item.type === 'contact') navigateTo(`/admin/contacts/${item.id}`);
      else if (item.type === 'organization') navigateTo(`/admin/companies/${item.id}`);
      else {
        const person = results?.users.find(u => u.id === item.id);
        navigateTo(person?.contact_id ? `/admin/contacts/${person.contact_id}` : '/admin/contacts');
      }
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  if (!open) return null;

  let currentFlatIndex = 0;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-[15vh]">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-sm"
        style={{ animation: 'fadeIn 0.15s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
        onClick={() => setOpen(false)}
      />

      {/* Dialog */}
      <div
        className="relative w-full max-w-xl mx-4 rounded-2xl bg-background border border-border shadow-2xl overflow-hidden"
        style={{ animation: 'fadeInUp 0.2s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        {/* Search input */}
        <div className="relative">
          <div className="flex items-center gap-3.5 px-5 py-4">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10">
              <MagnifyingGlassIcon className="h-[18px] w-[18px] text-primary" strokeWidth={2} />
            </div>
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Search applications, contacts, entities, documents..."
              className="flex-1 bg-transparent text-[15px] text-foreground placeholder:text-muted-foreground/60 outline-none"
            />
            {loading && (
              <div className="h-4.5 w-4.5 shrink-0 rounded-full border-2 border-muted-foreground/20 border-t-primary animate-spin" />
            )}
            {query && !loading && (
              <button
                onClick={() => { setQuery(''); setResults(null); inputRef.current?.focus(); }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground/60 hover:text-foreground hover:bg-secondary transition-colors"
              >
                <XMarkIcon className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            )}
            <kbd className="hidden sm:inline-flex shrink-0 items-center rounded-lg bg-secondary/80 px-2 py-1 text-[11px] font-medium text-muted-foreground/70 border border-border/50">
              ESC
            </kbd>
          </div>
          {results && query.length >= 2 && ((results.entity_type_counts?.all ?? 0) > 0 || entityType) && (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-5 pb-3">
              <span className="text-[12px] font-medium text-muted-foreground">Entities</span>
              <EntityTypeFilter
                onlyFound
                value={entityType}
                counts={results.entity_type_counts ?? {}}
                onChange={(type) => { setEntityType(type); inputRef.current?.focus(); }}
              />
            </div>
          )}
          <div className="mx-5 border-b border-border" />
        </div>

        {/* Results */}
        <div className="max-h-[50vh] overflow-y-auto">
          {query.length < 2 ? (
            <div className="py-10 text-center">
              <p className="text-[13px] text-muted-foreground">Type at least 2 characters to search</p>
            </div>
          ) : loading && !results ? (
            <div className="py-10 text-center">
              <p className="text-[13px] text-muted-foreground">Searching...</p>
            </div>
          ) : results && flatItems.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-[13px] text-muted-foreground">{entityType ? entityType === 'none' ? `No entities without a type match “${query}”` : `No ${entityTypeFilterLabel(entityType)} match “${query}”` : `No results for "${query}"`}</p>
            </div>
          ) : results ? (
            <div className="py-2">
              {/* Applications */}
              {results.applications.length > 0 && (
                <div>
                  <p className="px-4 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    Applications
                  </p>
                  {results.applications.map((app) => {
                    const idx = currentFlatIndex++;
                    const isSelected = idx === selectedIndex;
                    return (
                      <button
                        key={app.id}
                        onClick={() => navigateTo(`/admin/applications/${app.id}`)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${isSelected ? 'bg-secondary' : 'hover:bg-secondary/50'}`}
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                          <DocumentTextIcon className="h-4 w-4 text-primary" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="text-[13px] font-medium text-foreground truncate">
                              {app.business_name || app.applicant_name || 'Unknown'}{' '}
                              <span className="text-muted-foreground font-normal capitalize">— {app.loan_type}</span>
                            </p>
                          </div>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {app.business_name && app.applicant_name && `${app.applicant_name} · `}
                            ${Number(app.amount).toLocaleString('en-AU')}
                            {app.lend_ref && ` · ${app.lend_ref}`}
                            {app.created_at && ` · ${formatDate(app.created_at)}`}
                          </p>
                        </div>
                        <span className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium capitalize ${STATUS_BADGE[app.status]}`}>
                          {app.status}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Contacts */}
              {(results.contacts ?? []).length > 0 && (
                <div>
                  <p className="px-4 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    Contacts
                  </p>
                  {results.contacts.map((c) => {
                    const idx = currentFlatIndex++;
                    const isSelected = idx === selectedIndex;
                    return (
                      <button
                        key={c.id}
                        onClick={() => navigateTo(`/admin/contacts/${c.id}`)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${isSelected ? 'bg-secondary' : 'hover:bg-secondary/50'}`}
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-chart-2/10">
                          <UserIcon className="h-4 w-4 text-chart-2" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] font-medium text-foreground truncate">{c.full_name}</p>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {[c.email, c.phone].filter(Boolean).join(' · ') || 'No contact details'}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Companies */}
              {(results.organizations ?? []).length > 0 && (
                <div>
                  <p className="px-4 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    Entities
                  </p>
                  {results.organizations.map((o) => {
                    const idx = currentFlatIndex++;
                    const isSelected = idx === selectedIndex;
                    return (
                      <button
                        key={o.id}
                        onClick={() => navigateTo(`/admin/companies/${o.id}`)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${isSelected ? 'bg-secondary' : 'hover:bg-secondary/50'}`}
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-chart-4/10">
                          <BuildingOfficeIcon className="h-4 w-4 text-chart-4" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] font-medium text-foreground truncate">{o.name}</p>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {[o.abn && `ABN ${o.abn}`, o.industry].filter(Boolean).join(' · ') || 'Entity'}
                          </p>
                        </div>
                        {o.entity_type && ENTITY_TYPE_CONFIG[o.entity_type] && (
                          <span className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium ${ENTITY_TYPE_CONFIG[o.entity_type].className}`}>
                            {ENTITY_TYPE_CONFIG[o.entity_type].label}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Users */}
              {results.users.length > 0 && (
                <div>
                  <p className="px-4 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    Users
                  </p>
                  {results.users.map((u) => {
                    const idx = currentFlatIndex++;
                    const isSelected = idx === selectedIndex;
                    return (
                      <button
                        key={u.id}
                        onClick={() => navigateTo(u.contact_id ? `/admin/contacts/${u.contact_id}` : '/admin/contacts')}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${isSelected ? 'bg-secondary' : 'hover:bg-secondary/50'}`}
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary">
                          <span className="text-[11px] font-semibold text-muted-foreground">
                            {u.full_name.charAt(0).toUpperCase()}
                          </span>
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] font-medium text-foreground truncate">{u.full_name}</p>
                          <p className="text-[11px] text-muted-foreground truncate">{u.email}</p>
                        </div>
                        <span className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium capitalize ${ROLE_BADGE[u.role]}`}>
                          {u.role}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Documents */}
              {results.documents.length > 0 && (
                <div>
                  <p className="px-4 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    Documents
                  </p>
                  {results.documents.map((doc) => {
                    const idx = currentFlatIndex++;
                    const isSelected = idx === selectedIndex;
                    return (
                      <button
                        key={doc.id}
                        onClick={() => navigateTo(`/admin/applications/${doc.application_id}`)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${isSelected ? 'bg-secondary' : 'hover:bg-secondary/50'}`}
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-chart-3/10">
                          <DocumentTextIcon className="h-4 w-4 text-chart-3" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] font-medium text-foreground truncate">{doc.original_filename}</p>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {DOC_TYPE_LABELS[doc.doc_type] || doc.doc_type}
                            {doc.user_name && ` · ${doc.user_name}`}
                            {doc.uploaded_at && ` · ${formatDate(doc.uploaded_at)}`}
                          </p>
                        </div>
                        {doc.is_verified && (
                          <span className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium bg-success/10 text-success">
                            Verified
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
        </div>

        {/* Footer */}
        {results && flatItems.length > 0 && (
          <div className="flex items-center gap-4 px-4 py-2 border-t border-border text-[11px] text-muted-foreground">
            <span className="flex items-center gap-1">
              <kbd className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px]">&uarr;&darr;</kbd>
              navigate
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px]">&crarr;</kbd>
              open
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px]">esc</kbd>
              close
            </span>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
