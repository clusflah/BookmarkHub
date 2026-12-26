import React, { useState, useEffect, useCallback } from 'react'
import ReactDOM from 'react-dom/client';
import { Container, Form, Button, Col, Row, Alert, ListGroup } from 'react-bootstrap';
import 'bootstrap/dist/css/bootstrap.min.css';
import './options.css'
import optionsStorage from '../../utils/optionsStorage'

const msg = (key: string, fallback: string) =>
    (browser.i18n.getMessage as (k: string) => string)(key) || fallback;

interface BackupInfo { ts: number; count: number }
interface HistoryInfo { ts: number; action: string; ok: boolean; message: string }

const Field: React.FC<{
    label: string; name: string; type?: string; placeholder?: string;
}> = ({ label, name, type = 'text', placeholder }) => (
    <Form.Group as={Row}>
        <Form.Label column="sm" sm={4} xs={4}>{label}</Form.Label>
        <Col sm={8} xs={8}>
            <Form.Control name={name} type={type} placeholder={placeholder ?? label} size="sm" />
        </Col>
    </Form.Group>
);

const Switch: React.FC<{ label: string; name: string }> = ({ label, name }) => (
    <Form.Group as={Row}>
        <Form.Label column="sm" sm={4} xs={4}>{label}</Form.Label>
        <Col sm={8} xs={8}>
            <Form.Check id={name} name={name} type="switch" />
        </Col>
    </Form.Group>
);

function fieldValue(name: string): string {
    const el = document.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
    return el?.value ?? '';
}

/** Ask for host permission for the configured backend origin, if needed. */
async function requestBackendPermission(): Promise<void> {
    const backend = fieldValue('backendType');
    const urlByBackend: Record<string, string> = {
        webdav: fieldValue('webdavURL'),
        s3: fieldValue('s3Endpoint'),
        gitlab: fieldValue('gitlabURL'),
        gitee: 'https://gitee.com',
    };
    const raw = urlByBackend[backend];
    if (!raw) return;
    try {
        const origin = new URL(raw).origin;
        await browser.permissions.request({ origins: [`${origin}/*`] });
    } catch {
        /* invalid URL or permission denied: the backend call will report it */
    }
}

const Options: React.FC = () => {
    const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const [backups, setBackups] = useState<BackupInfo[]>([]);
    const [history, setHistory] = useState<HistoryInfo[]>([]);

    const refreshState = useCallback(async () => {
        const state = await browser.runtime.sendMessage({ name: 'getState' }).catch(() => null);
        if (state?.ok) {
            setBackups(state.backups ?? []);
            setHistory(state.history ?? []);
        }
    }, []);

    useEffect(() => {
        optionsStorage.syncForm('#formOptions');
        void refreshState();
    }, [refreshState]);

    const run = async (name: string, extra: Record<string, unknown> = {}) => {
        setBusy(true);
        setStatus(null);
        try {
            await requestBackendPermission();
            const result = await browser.runtime.sendMessage({ name, ...extra });
            setStatus({ ok: !!result?.ok, text: result?.message ?? '' });
            await refreshState();
            return result;
        } catch (error: any) {
            setStatus({ ok: false, text: error?.message ?? String(error) });
        } finally {
            setBusy(false);
        }
    };

    const exportData = async () => {
        const result = await browser.runtime.sendMessage({ name: 'exportData' });
        if (!result?.ok) {
            setStatus({ ok: false, text: result?.message ?? 'Export failed' });
            return;
        }
        const blob = new Blob([result.data], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `BookmarkHub-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const importFile = async (file: File | undefined) => {
        if (!file) return;
        if (!confirm(msg('importConfirm', 'Import will replace all local bookmarks (a backup is saved first). Continue?'))) return;
        const text = await file.text();
        await run('importData', { data: text });
    };

    return (
        <Container>
            <h5>BookmarkHub</h5>
            {status && <Alert variant={status.ok ? 'success' : 'danger'}>{status.text}</Alert>}
            <Form id='formOptions' name='formOptions'>
                <Form.Group as={Row}>
                    <Form.Label column="sm" sm={4} xs={4}>{msg('backendType', '同步后端')}</Form.Label>
                    <Col sm={8} xs={8}>
                        <Form.Control name="backendType" as="select" size="sm">
                            <option value="gist">GitHub Gist</option>
                            <option value="github">{msg('backendGithub', 'GitHub 仓库')}</option>
                            <option value="gitee">{msg('backendGitee', 'Gitee 仓库')}</option>
                            <option value="gitlab">{msg('backendGitlab', 'GitLab 仓库')}</option>
                            <option value="webdav">WebDAV (NAS / Nextcloud)</option>
                            <option value="s3">S3 / R2 / MinIO</option>
                        </Form.Control>
                    </Col>
                </Form.Group>

                <details open>
                    <summary>GitHub Gist / {msg('backendGithub', 'GitHub 仓库')}</summary>
                    <Field label={msg('githubToken', 'GitHub Token')} name="githubToken" type="password" />
                    <Field label={msg('gistID', 'Gist ID')} name="gistID" />
                    <Field label={msg('gistFileName', 'Gist 文件名')} name="gistFileName" />
                    <Field label={msg('repoOwner', '仓库所有者')} name="repoOwner" placeholder="owner" />
                    <Field label={msg('repoName', '仓库名')} name="repoName" placeholder="repo" />
                    <Field label={msg('repoBranch', '分支')} name="repoBranch" placeholder="main" />
                    <Field label={msg('repoPath', '文件路径')} name="repoPath" placeholder="BookmarkHub.json" />
                </details>

                <details>
                    <summary>Gitee</summary>
                    <Field label="Gitee Token" name="giteeToken" type="password" />
                    <p className="text-muted small">{msg('giteeHint', '仓库所有者/仓库名/分支/路径与 GitHub 仓库共用上面的字段')}</p>
                </details>

                <details>
                    <summary>GitLab</summary>
                    <Field label="GitLab URL" name="gitlabURL" placeholder="https://gitlab.com" />
                    <Field label="GitLab Token" name="gitlabToken" type="password" />
                    <Field label={msg('gitlabProject', '项目 (id 或 group/project)')} name="gitlabProject" />
                    <Field label={msg('repoBranch', '分支')} name="gitlabBranch" placeholder="main" />
                    <Field label={msg('repoPath', '文件路径')} name="gitlabPath" placeholder="BookmarkHub.json" />
                </details>

                <details>
                    <summary>WebDAV</summary>
                    <Field label="WebDAV URL" name="webdavURL" placeholder="https://nas.example.com:5006/BookmarkHub.json" />
                    <Field label={msg('username', '用户名')} name="webdavUsername" />
                    <Field label={msg('password', '密码')} name="webdavPassword" type="password" />
                </details>

                <details>
                    <summary>S3</summary>
                    <Field label="Endpoint" name="s3Endpoint" placeholder="https://<account>.r2.cloudflarestorage.com" />
                    <Field label="Region" name="s3Region" placeholder="auto" />
                    <Field label="Bucket" name="s3Bucket" />
                    <Field label="Key" name="s3Key" placeholder="BookmarkHub.json" />
                    <Field label="Access Key" name="s3AccessKey" />
                    <Field label="Secret Key" name="s3SecretKey" type="password" />
                </details>

                <details open>
                    <summary>{msg('syncBehaviour', '同步行为')}</summary>
                    <Switch label={msg('autoSync', '自动同步')} name="autoSync" />
                    <Field label={msg('autoSyncInterval', '自动同步间隔（分钟）')} name="autoSyncInterval" type="number" />
                    <Switch label={msg('syncOnChange', '书签变更后自动同步')} name="syncOnChange" />
                    <Field label={msg('deleteThreshold', '删除保护阈值（%，0=关闭）')} name="deleteThreshold" type="number" />
                    <Switch label={msg('enableNotifications', '使用消息通知')} name="enableNotify" />
                </details>

                <details open>
                    <summary>{msg('encryption', '端到端加密')}</summary>
                    <Switch label={msg('encryptEnabled', '启用加密 (AES-GCM)')} name="encryptEnabled" />
                    <Field label={msg('encryptPassword', '加密密码')} name="encryptPassword" type="password" />
                    <p className="text-muted small">{msg('encryptHint', '所有设备必须使用相同密码；忘记密码将无法解密远程数据')}</p>
                </details>
            </Form>

            <div className="mt-3 mb-3">
                <Button size="sm" variant="primary" disabled={busy} onClick={() => run('testBackend')}>
                    {msg('testConnection', '测试连接')}
                </Button>{' '}
                <Button size="sm" variant="success" disabled={busy} onClick={() => run('sync')}>
                    {msg('syncBookmarks', '同步书签')}
                </Button>{' '}
                <Button size="sm" variant="outline-secondary" disabled={busy} onClick={exportData}>
                    {msg('exportBookmarks', '导出')}
                </Button>{' '}
                <label className="btn btn-sm btn-outline-secondary mb-0">
                    {msg('importBookmarks', '导入')}
                    <input type="file" accept="application/json,.json" hidden
                        onChange={(e) => void importFile(e.target.files?.[0])} />
                </label>
            </div>

            {backups.length > 0 && (
                <>
                    <h6>{msg('localBackups', '本地备份')}</h6>
                    <ListGroup className="mb-3">
                        {backups.map((b) => (
                            <ListGroup.Item key={b.ts} className="d-flex justify-content-between align-items-center py-1">
                                <span>{new Date(b.ts).toLocaleString()} · {b.count} {msg('bookmarksUnit', '个书签')}</span>
                                <Button size="sm" variant="outline-primary" disabled={busy}
                                    onClick={() => {
                                        if (confirm(msg('restoreConfirm', 'Restore this backup? Current bookmarks will be backed up first.'))) {
                                            void run('restoreBackup', { ts: b.ts });
                                        }
                                    }}>
                                    {msg('restore', '恢复')}
                                </Button>
                            </ListGroup.Item>
                        ))}
                    </ListGroup>
                </>
            )}

            {history.length > 0 && (
                <>
                    <h6>{msg('syncHistory', '同步记录')}</h6>
                    <ListGroup className="mb-3">
                        {history.slice(0, 10).map((h, i) => (
                            <ListGroup.Item key={`${h.ts}-${i}`} variant={h.ok ? undefined : 'danger'} className="py-1">
                                {new Date(h.ts).toLocaleString()} · {h.action} · {h.message}
                            </ListGroup.Item>
                        ))}
                    </ListGroup>
                </>
            )}

            <p>
                <a href="https://github.com/dudor/BookmarkHub" target="_blank" rel="noreferrer">
                    {msg('help', '帮助')}
                </a>
            </p>
        </Container>
    )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <Options />
    </React.StrictMode>,
);
