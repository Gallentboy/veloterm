import {
  AlertCircle,
  Check,
  Cloud,
  Copy,
  Download,
  Eye,
  FileText,
  Folder,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/Checkbox';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { getDbKv, setDbKv } from '@/services/dbStorage';

interface S3Profile {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  pathStyle: boolean;
  insecureTls: boolean;
}

interface S3BucketInfo {
  name: string;
  creationDate: string;
}

interface S3ObjectItem {
  key: string;
  name: string;
  isDir: boolean;
  size: number;
  lastModified: string;
  etag: string;
}

interface S3ListObjectsResult {
  bucket: string;
  prefix: string;
  items: S3ObjectItem[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
}

interface S3PreviewResult {
  key: string;
  contentType: string;
  size: number;
  isImage: boolean;
  text: string | null;
  base64: string | null;
  truncated: boolean;
}

const PROFILES_KV_KEY = 'veloterm:s3:profiles';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export const S3BrowserScreen = memo(function S3BrowserScreen() {
  const { t } = useTranslation();

  const [profiles, setProfiles] = useState<S3Profile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [showProfileForm, setShowProfileForm] = useState(false);

  // 表单字段
  const [formName, setFormName] = useState('MinIO Local');
  const [formEndpoint, setFormEndpoint] = useState('http://127.0.0.1:9000');
  const [formRegion, setFormRegion] = useState('us-east-1');
  const [formAccessKey, setFormAccessKey] = useState('');
  const [formSecretKey, setFormSecretKey] = useState('');
  const [formPathStyle, setFormPathStyle] = useState(true);
  const [formInsecureTls, setFormInsecureTls] = useState(false);

  const [buckets, setBuckets] = useState<S3BucketInfo[]>([]);
  const [selectedBucket, setSelectedBucket] = useState<string>('');
  const [prefix, setPrefix] = useState<string>('');
  const [items, setItems] = useState<S3ObjectItem[]>([]);
  const [nextToken, setNextToken] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [preview, setPreview] = useState<S3PreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [presignExpiry, setPresignExpiry] = useState('3600');
  const [presignedUrl, setPresignedUrl] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [deleteKeysConfirm, setDeleteKeysConfirm] = useState<string[] | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    const raw = getDbKv(PROFILES_KV_KEY);
    if (!raw) {
      setShowProfileForm(true);
      return;
    }
    try {
      const parsed = JSON.parse(raw) as S3Profile[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        setProfiles(parsed);
        setSelectedProfileId(parsed[0].id);
      } else {
        setShowProfileForm(true);
      }
    } catch {
      setShowProfileForm(true);
    }
  }, []);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) ?? null,
    [profiles, selectedProfileId],
  );

  const profileOptions = useMemo(
    () =>
      profiles.map((p) => ({
        value: p.id,
        label: p.name,
        description: p.endpoint,
      })),
    [profiles],
  );

  const expiryOptions = useMemo(
    () => [
      { value: '300', label: t('s3Browser.expiry5Min', '5 分钟') },
      { value: '3600', label: t('s3Browser.expiry1Hour', '1 小时') },
      { value: '86400', label: t('s3Browser.expiry24Hours', '24 小时') },
      { value: '604800', label: t('s3Browser.expiry7Days', '7 天') },
    ],
    [t],
  );

  const persistProfiles = useCallback(async (next: S3Profile[]) => {
    setProfiles(next);
    await setDbKv(PROFILES_KV_KEY, JSON.stringify(next));
  }, []);

  const handleSaveProfile = useCallback(async () => {
    if (!formEndpoint.trim() || !formAccessKey.trim() || !formSecretKey.trim()) return;
    const newProfile: S3Profile = {
      id: `s3-${Date.now()}`,
      name: formName.trim() || formEndpoint.trim(),
      endpoint: formEndpoint.trim(),
      region: formRegion.trim() || 'us-east-1',
      accessKey: formAccessKey.trim(),
      secretKey: formSecretKey.trim(),
      pathStyle: formPathStyle,
      insecureTls: formInsecureTls,
    };
    const next = [...profiles, newProfile];
    await persistProfiles(next);
    setSelectedProfileId(newProfile.id);
    setShowProfileForm(false);
  }, [
    formName,
    formEndpoint,
    formRegion,
    formAccessKey,
    formSecretKey,
    formPathStyle,
    formInsecureTls,
    profiles,
    persistProfiles,
  ]);

  const handleDeleteActiveProfile = useCallback(async () => {
    if (!activeProfile) return;
    const next = profiles.filter((p) => p.id !== activeProfile.id);
    await persistProfiles(next);
    setSelectedProfileId(next[0]?.id ?? '');
    setBuckets([]);
    setSelectedBucket('');
    setItems([]);
  }, [activeProfile, profiles, persistProfiles]);

  const loadBuckets = useCallback(async () => {
    if (!activeProfile) return;
    setLoading(true);
    setError(null);
    try {
      const list = await invoke<S3BucketInfo[]>('s3_list_buckets', { config: activeProfile });
      setBuckets(list);
      if (list.length > 0 && !list.some((b) => b.name === selectedBucket)) {
        setSelectedBucket(list[0].name);
        setPrefix('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [activeProfile, selectedBucket]);

  const loadObjects = useCallback(
    async (bucketName: string, targetPrefix: string, token: string | null = null, append = false) => {
      if (!activeProfile || !bucketName) return;
      setLoading(true);
      setError(null);
      try {
        const res = await invoke<S3ListObjectsResult>('s3_list_objects', {
          config: activeProfile,
          bucket: bucketName,
          prefix: targetPrefix,
          continuationToken: token,
        });
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setNextToken(res.isTruncated ? res.nextContinuationToken : null);
        if (!append) setSelectedKeys(new Set());
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [activeProfile],
  );

  useEffect(() => {
    if (activeProfile) {
      void loadBuckets();
    }
  }, [activeProfile]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (activeProfile && selectedBucket) {
      void loadObjects(selectedBucket, prefix, null, false);
    }
  }, [activeProfile, selectedBucket, prefix, loadObjects]);

  const handlePreview = useCallback(
    async (item: S3ObjectItem) => {
      if (!activeProfile || !selectedBucket || item.isDir) return;
      setPreviewLoading(true);
      setPresignedUrl(null);
      setError(null);
      try {
        const res = await invoke<S3PreviewResult>('s3_preview_object', {
          config: activeProfile,
          bucket: selectedBucket,
          key: item.key,
        });
        setPreview(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setPreviewLoading(false);
      }
    },
    [activeProfile, selectedBucket],
  );

  const handleDownload = useCallback(
    async (item: S3ObjectItem) => {
      if (!activeProfile || !selectedBucket || item.isDir) return;
      setError(null);
      try {
        await invoke('s3_download_object', {
          config: activeProfile,
          bucket: selectedBucket,
          key: item.key,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeProfile, selectedBucket],
  );

  const handleUpload = useCallback(async () => {
    if (!activeProfile || !selectedBucket) return;
    setError(null);
    setLoading(true);
    try {
      const uploadedKey = await invoke<string | null>('s3_upload_pick_and_put', {
        config: activeProfile,
        bucket: selectedBucket,
        prefix,
      });
      if (uploadedKey) {
        await loadObjects(selectedBucket, prefix, null, false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [activeProfile, selectedBucket, prefix, loadObjects]);

  const handlePresign = useCallback(
    async (key: string) => {
      if (!activeProfile || !selectedBucket) return;
      try {
        const url = await invoke<string>('s3_presign_url', {
          config: activeProfile,
          bucket: selectedBucket,
          key,
          expiresSecs: Number(presignExpiry) || 3600,
        });
        setPresignedUrl(url);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeProfile, selectedBucket, presignExpiry],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!activeProfile || !selectedBucket || !deleteKeysConfirm?.length) return;
    setDeleteBusy(true);
    try {
      await invoke('s3_delete_objects', {
        config: activeProfile,
        bucket: selectedBucket,
        keys: deleteKeysConfirm,
      });
      setDeleteKeysConfirm(null);
      await loadObjects(selectedBucket, prefix, null, false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteBusy(false);
    }
  }, [activeProfile, selectedBucket, deleteKeysConfirm, prefix, loadObjects]);

  const breadcrumbs = useMemo(() => {
    const parts = prefix.split('/').filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      prefix: `${parts.slice(0, idx + 1).join('/')}/`,
    }));
  }, [prefix]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.name.toLowerCase().includes(q));
  }, [items, searchQuery]);

  const toggleSelectKey = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {/* 顶部连接选择与工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Cloud className="size-4 text-terminal-blue" />
          <div className="w-56">
            <SelectMenu
              value={selectedProfileId}
              options={profileOptions}
              placeholder={t('s3Browser.selectProfile')}
              onChange={(v) => {
                setSelectedProfileId(v);
                setSelectedBucket('');
                setPrefix('');
              }}
            />
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setShowProfileForm((v) => !v)}
          >
            <Plus className="size-3.5" />
            <span>{t('s3Browser.newProfile')}</span>
          </Button>
          {activeProfile ? (
            <ControlHintTooltip title={t('s3Browser.deleteProfile')} side="bottom">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                onClick={() => void handleDeleteActiveProfile()}
                className="size-7 text-terminal-red"
              >
                <Trash2 className="size-3.5" />
              </Button>
            </ControlHintTooltip>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-48">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('s3Browser.filterPlaceholder')}
              className="h-7 w-full rounded-md border border-border/70 bg-background pr-2 pl-8 text-ui-xs outline-none focus:border-terminal-blue"
            />
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!activeProfile || !selectedBucket || loading}
            onClick={() => void handleUpload()}
          >
            <Upload className="size-3.5 text-terminal-blue" />
            <span>{t('s3Browser.upload')}</span>
          </Button>
          {selectedKeys.size > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="destructive"
              onClick={() => setDeleteKeysConfirm(Array.from(selectedKeys))}
            >
              <Trash2 className="size-3.5" />
              <span>{t('s3Browser.deleteSelected', { count: selectedKeys.size })}</span>
            </Button>
          ) : null}
          <ControlHintTooltip title={t('s3Browser.refresh')} side="bottom" align="end">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={!activeProfile || loading}
              onClick={() => {
                if (selectedBucket) void loadObjects(selectedBucket, prefix, null, false);
                else void loadBuckets();
              }}
              className="size-7"
            >
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            </Button>
          </ControlHintTooltip>
        </div>
      </div>

      {/* 新建连接配置面板 */}
      {showProfileForm ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-surface/50 px-3 py-2.5 text-ui-xs">
          <Settings2 className="size-4 text-terminal-blue" />
          <input
            type="text"
            value={formName}
            onChange={(e) => setFormName(e.target.value)}
            placeholder={t('s3Browser.profileName')}
            className="h-7 w-32 rounded border border-border/70 bg-background px-2 outline-none focus:border-terminal-blue"
          />
          <input
            type="text"
            value={formEndpoint}
            onChange={(e) => setFormEndpoint(e.target.value)}
            placeholder="https://s3.amazonaws.com / http://127.0.0.1:9000"
            className="h-7 w-64 rounded border border-border/70 bg-background px-2 font-mono outline-none focus:border-terminal-blue"
          />
          <input
            type="text"
            value={formRegion}
            onChange={(e) => setFormRegion(e.target.value)}
            placeholder="us-east-1"
            className="h-7 w-28 rounded border border-border/70 bg-background px-2 font-mono outline-none focus:border-terminal-blue"
          />
          <input
            type="text"
            value={formAccessKey}
            onChange={(e) => setFormAccessKey(e.target.value)}
            placeholder={t('s3Browser.accessKeyPlaceholder', 'Access Key')}
            className="h-7 w-36 rounded border border-border/70 bg-background px-2 font-mono outline-none focus:border-terminal-blue"
          />
          <input
            type="password"
            value={formSecretKey}
            onChange={(e) => setFormSecretKey(e.target.value)}
            placeholder={t('s3Browser.secretKeyPlaceholder', 'Secret Key')}
            className="h-7 w-36 rounded border border-border/70 bg-background px-2 font-mono outline-none focus:border-terminal-blue"
          />
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-foreground-subtle select-none">
            <Checkbox
              checked={formPathStyle}
              onChange={setFormPathStyle}
            />
            <span>{t('s3Browser.pathStyle', '路径风格（Path-Style）')}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-foreground-subtle select-none">
            <Checkbox
              checked={formInsecureTls}
              onChange={setFormInsecureTls}
            />
            <span>{t('httpClient.insecureTls')}</span>
          </label>
          <Button type="button" size="xs" onClick={() => void handleSaveProfile()}>
            {t('s3Browser.saveConnect')}
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setShowProfileForm(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : null}

      {error ? (
        <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-2 text-ui-xs text-terminal-red">
          <AlertCircle className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <button type="button" onClick={() => setError(null)} className="rounded p-0.5">
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* 主工作区：左 Bucket + 中对象列表 + 右预览/预签名 */}
      <div className="flex min-h-0 flex-1 gap-3 overflow-hidden p-3">
        {/* Bucket 侧栏 */}
        <div className="flex w-52 shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          <div className="border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs font-semibold text-foreground">
            {t('s3Browser.bucketsTitle', '存储桶 ({{count}})', { count: buckets.length })}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {buckets.map((b) => (
              <button
                key={b.name}
                type="button"
                onClick={() => {
                  setSelectedBucket(b.name);
                  setPrefix('');
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-xs transition-colors',
                  selectedBucket === b.name
                    ? 'bg-selected font-semibold text-foreground'
                    : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                )}
              >
                <Cloud className="size-3.5 shrink-0 text-terminal-blue" />
                <span className="truncate">{b.name}</span>
              </button>
            ))}
          </div>
        </div>

        {/* 对象列表 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          {/* 面包屑 */}
          <div className="flex flex-wrap items-center gap-1 border-b border-border/60 bg-surface/70 px-3 py-2 font-mono text-ui-xs">
            <button
              type="button"
              onClick={() => setPrefix('')}
              className="font-semibold text-terminal-blue hover:underline"
            >
              {selectedBucket || '-'}
            </button>
            {breadcrumbs.map((bc) => (
              <span key={bc.prefix} className="inline-flex items-center gap-1">
                <span className="text-foreground-subtlest">/</span>
                <button
                  type="button"
                  onClick={() => setPrefix(bc.prefix)}
                  className="text-foreground hover:text-terminal-blue hover:underline"
                >
                  {bc.name}
                </button>
              </span>
            ))}
          </div>

          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full border-collapse text-left text-ui-xs">
              <thead className="sticky top-0 bg-surface text-foreground-subtle">
                <tr className="border-b border-border/50">
                  <th className="w-8 px-2 py-1.5" />
                  <th className="px-2 py-1.5 font-medium">{t('s3Browser.colName')}</th>
                  <th className="px-2 py-1.5 font-medium">{t('s3Browser.colSize')}</th>
                  <th className="px-2 py-1.5 font-medium">{t('s3Browser.colModified')}</th>
                  <th className="px-3 py-1.5 text-right font-medium">{t('s3Browser.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-10 text-center text-foreground-subtlest">
                      {activeProfile ? t('s3Browser.emptyObjects') : t('s3Browser.noProfileHint')}
                    </td>
                  </tr>
                ) : (
                  filteredItems.map((item) => (
                    <tr key={item.key} className="border-b border-border/30 hover:bg-hover/40">
                      <td className="px-2 py-1.5">
                        {!item.isDir ? (
                          <Checkbox
                            checked={selectedKeys.has(item.key)}
                            onChange={() => toggleSelectKey(item.key)}
                          />
                        ) : null}
                      </td>
                      <td className="px-2 py-1.5">
                        {item.isDir ? (
                          <button
                            type="button"
                            onClick={() => setPrefix(item.key)}
                            className="inline-flex items-center gap-1.5 font-medium text-foreground hover:text-terminal-blue"
                          >
                            <Folder className="size-3.5 text-warning" />
                            <span>{item.name}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handlePreview(item)}
                            className="inline-flex items-center gap-1.5 font-mono text-foreground hover:text-terminal-blue"
                          >
                            <FileText className="size-3.5 text-terminal-blue" />
                            <span>{item.name}</span>
                          </button>
                        )}
                      </td>
                      <td className="px-2 py-1.5 font-mono text-foreground-subtle">
                        {item.isDir ? '-' : formatBytes(item.size)}
                      </td>
                      <td className="px-2 py-1.5 font-mono text-ui-2xs text-foreground-subtlest">
                        {item.lastModified ? item.lastModified.replace('T', ' ').slice(0, 19) : '-'}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {!item.isDir ? (
                          <div className="inline-flex items-center gap-0.5">
                            <ControlHintTooltip title={t('s3Browser.preview')} side="top">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                onClick={() => void handlePreview(item)}
                                className="size-6 text-terminal-blue"
                              >
                                <Eye className="size-3" />
                              </Button>
                            </ControlHintTooltip>
                            <ControlHintTooltip title={t('s3Browser.presign')} side="top">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                onClick={() => void handlePresign(item.key)}
                                className="size-6 text-foreground-subtle"
                              >
                                <Link2 className="size-3" />
                              </Button>
                            </ControlHintTooltip>
                            <ControlHintTooltip title={t('s3Browser.download')} side="top">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                onClick={() => void handleDownload(item)}
                                className="size-6 text-terminal-green"
                              >
                                <Download className="size-3" />
                              </Button>
                            </ControlHintTooltip>
                            <ControlHintTooltip title={t('s3Browser.delete')} side="top">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                onClick={() => setDeleteKeysConfirm([item.key])}
                                className="size-6 text-terminal-red"
                              >
                                <Trash2 className="size-3" />
                              </Button>
                            </ControlHintTooltip>
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            {nextToken ? (
              <div className="flex justify-center py-3">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loading}
                  onClick={() => void loadObjects(selectedBucket, prefix, nextToken, true)}
                >
                  {t('s3Browser.loadMore')}
                </Button>
              </div>
            ) : null}
          </div>
        </div>

        {/* 右侧预览 / 预签名面板 */}
        {preview || previewLoading || presignedUrl ? (
          <div className="flex w-[420px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs">
              <span className="min-w-0 flex-1 truncate font-mono font-semibold text-foreground">
                {preview?.key ?? t('s3Browser.presignedUrlTitle', '预签名 URL')}
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                onClick={() => {
                  setPreview(null);
                  setPresignedUrl(null);
                }}
                className="size-6"
              >
                <X className="size-3" />
              </Button>
            </div>

            {preview ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-3 py-1.5 text-ui-2xs">
                <span className="font-mono text-foreground-subtlest">
                  {preview.contentType} · {formatBytes(preview.size)}
                </span>
                <div className="flex items-center gap-1.5">
                  <div className="w-24">
                    <SelectMenu
                      value={presignExpiry}
                      options={expiryOptions}
                      onChange={(v) => setPresignExpiry(v)}
                    />
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void handlePresign(preview.key)}
                  >
                    <Link2 className="size-3" />
                    <span>{t('s3Browser.presign')}</span>
                  </Button>
                </div>
              </div>
            ) : null}

            {presignedUrl ? (
              <div className="flex flex-col gap-1.5 border-b border-border/50 bg-background/70 p-2.5">
                <div className="flex items-center justify-between text-ui-2xs font-semibold text-terminal-blue">
                  <span>{t('s3Browser.presignedUrlTitle', '预签名 URL')}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void navigator.clipboard.writeText(presignedUrl);
                      setCopiedUrl(true);
                      window.setTimeout(() => setCopiedUrl(false), 1500);
                    }}
                  >
                    {copiedUrl ? <Check className="size-3 text-terminal-green" /> : <Copy className="size-3" />}
                    <span>{t('s3Browser.copyUrl')}</span>
                  </Button>
                </div>
                <div className="max-h-20 overflow-auto rounded border border-border/50 bg-surface p-1.5 font-mono text-ui-xs break-all text-foreground-subtle">
                  {presignedUrl}
                </div>
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-auto p-3">
              {previewLoading ? (
                <div className="flex h-full items-center justify-center">
                  <Spinner className="size-5" />
                </div>
              ) : preview?.isImage && preview.base64 ? (
                <img
                  src={`data:${preview.contentType};base64,${preview.base64}`}
                  alt={preview.key}
                  className="max-h-full max-w-full rounded border border-border/40 object-contain"
                />
              ) : preview?.text !== null && preview?.text !== undefined ? (
                <pre className="font-mono text-ui-2xs leading-relaxed text-foreground-subtle whitespace-pre-wrap">
                  {preview.text}
                </pre>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={deleteKeysConfirm !== null}
        title={t('s3Browser.deleteConfirmTitle')}
        description={t('s3Browser.deleteConfirmDesc', { count: deleteKeysConfirm?.length ?? 0 })}
        confirmLabel={t('s3Browser.delete')}
        busy={deleteBusy}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteKeysConfirm(null)}
      />
    </section>
  );
});
