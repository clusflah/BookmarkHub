import React, { useState, useEffect, useCallback } from 'react'
import ReactDOM from 'react-dom/client';
import { Dropdown, Badge } from 'react-bootstrap';
import { IconContext } from 'react-icons'
import {
    AiOutlineCloudUpload, AiOutlineCloudDownload,
    AiOutlineCloudSync, AiOutlineSetting, AiOutlineClear,
    AiOutlineInfoCircle, AiOutlineGithub
} from 'react-icons/ai'
import 'bootstrap/dist/css/bootstrap.min.css';
import './popup.css'

const Popup: React.FC = () => {
    const [count, setCount] = useState({ local: 0, remote: 0 })
    const [lastSync, setLastSync] = useState<string>('')
    const [busy, setBusy] = useState(false)

    const refresh = useCallback(async () => {
        const state = await browser.runtime.sendMessage({ name: 'getState' }).catch(() => null);
        if (state?.ok) {
            setCount({ local: state.localCount ?? 0, remote: state.remoteCount ?? 0 });
            if (state.lastSyncAt) {
                const when = new Date(state.lastSyncAt).toLocaleString();
                setLastSync(`${when} ${state.lastSyncStatus === 'ok' ? '✓' : '✗'}`);
            }
        }
    }, []);

    useEffect(() => { void refresh(); }, [refresh]);

    const run = async (name: string, force = false) => {
        setBusy(true);
        try {
            const result = await browser.runtime.sendMessage({ name, force });
            if (result && !result.ok && !force && String(result.message).includes('Delete protection')) {
                if (confirm(`${result.message}\n\nForce anyway?`)) {
                    await run(name, true);
                    return;
                }
            }
        } catch (error) {
            console.error(error);
        } finally {
            setBusy(false);
            void refresh();
        }
    };

    const item = (name: string, icon: React.ReactNode, labelKey: string, descKey?: string) => (
        <Dropdown.Item
            as="button"
            disabled={busy}
            title={descKey ? (browser.i18n.getMessage as (k: string) => string)(descKey) : undefined}
            onClick={() => void run(name)}
        >
            {icon}{(browser.i18n.getMessage as (k: string) => string)(labelKey)}
        </Dropdown.Item>
    );

    return (
        <IconContext.Provider value={{ className: 'dropdown-item-icon' }}>
            <Dropdown.Menu show>
                {item('sync', <AiOutlineCloudSync />, 'syncBookmarks', 'syncBookmarksDesc')}
                {item('upload', <AiOutlineCloudUpload />, 'uploadBookmarks', 'uploadBookmarksDesc')}
                {item('download', <AiOutlineCloudDownload />, 'downloadBookmarks', 'downloadBookmarksDesc')}
                {item('removeAll', <AiOutlineClear />, 'removeAllBookmarks', 'removeAllBookmarksDesc')}
                <Dropdown.Divider />
                <Dropdown.Item as="button" onClick={() => void run('setting')}>
                    <AiOutlineSetting />{browser.i18n.getMessage('settings')}
                </Dropdown.Item>
                {lastSync && (
                    <Dropdown.ItemText title={browser.i18n.getMessage('lastSync')}>
                        {browser.i18n.getMessage('lastSync')}: {lastSync}
                    </Dropdown.ItemText>
                )}
                <Dropdown.ItemText>
                    <AiOutlineInfoCircle /><a href="https://github.com/dudor/BookmarkHub" target="_blank" rel="noreferrer">{browser.i18n.getMessage('help')}</a>|
                    <Badge variant="light" title={browser.i18n.getMessage('localCount')}>{count.local}</Badge>/<Badge variant="light" title={browser.i18n.getMessage('remoteCount')}>{count.remote}</Badge>|
                    <a href="https://github.com/dudor" target="_blank" rel="noreferrer" title={browser.i18n.getMessage('author')}><AiOutlineGithub /></a>
                </Dropdown.ItemText>
            </Dropdown.Menu>
        </IconContext.Provider>
    )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <Popup />
    </React.StrictMode>,
);
