import { Options } from 'webext-options-sync';
import optionsStorage, { optionDefaults } from './optionsStorage'

export type BackendType = 'gist' | 'github' | 'gitee' | 'gitlab' | 'webdav' | 's3';

export class SettingBase implements Options {
    constructor() { }
    [key: string]: string | number | boolean;
    backendType: string = optionDefaults.backendType;
    githubToken: string = '';
    gistID: string = '';
    gistFileName: string = 'BookmarkHub';
    githubURL: string = 'https://api.github.com';
    repoOwner: string = '';
    repoName: string = '';
    repoBranch: string = 'main';
    repoPath: string = 'BookmarkHub.json';
    giteeToken: string = '';
    gitlabURL: string = 'https://gitlab.com';
    gitlabToken: string = '';
    gitlabProject: string = '';
    gitlabBranch: string = 'main';
    gitlabPath: string = 'BookmarkHub.json';
    webdavURL: string = '';
    webdavUsername: string = '';
    webdavPassword: string = '';
    s3Endpoint: string = '';
    s3Region: string = 'auto';
    s3Bucket: string = '';
    s3Key: string = 'BookmarkHub.json';
    s3AccessKey: string = '';
    s3SecretKey: string = '';
    enableNotify: boolean = true;
    autoSync: boolean = false;
    autoSyncInterval: number = 30;
    syncOnChange: boolean = true;
    deleteThreshold: number = 30;
    encryptEnabled: boolean = false;
    encryptPassword: string = '';
}

export class Setting extends SettingBase {
    private constructor() { super() }
    static async build(): Promise<Setting> {
        const options = await optionsStorage.getAll();
        const setting = new Setting();
        for (const key of Object.keys(optionDefaults)) {
            const value = (options as Record<string, unknown>)[key];
            if (value !== undefined) {
                (setting as Record<string, unknown>)[key] = value;
            }
        }
        // Form inputs may persist numbers as strings; normalize.
        setting.autoSyncInterval = Math.max(1, Number(setting.autoSyncInterval) || 30);
        setting.deleteThreshold = Math.min(100, Math.max(0, Number(setting.deleteThreshold) || 0));
        return setting;
    }
}
