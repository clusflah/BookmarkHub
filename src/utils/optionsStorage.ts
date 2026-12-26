import OptionsSync from 'webext-options-sync';
/* global OptionsSync */

export const optionDefaults = {
    // Backend selection: gist | github | gitee | gitlab | webdav | s3
    backendType: 'gist',
    // GitHub Gist (original backend)
    githubToken: '',
    gistID: '',
    gistFileName: 'BookmarkHub',
    githubURL: 'https://api.github.com',
    // GitHub / Gitee repository file
    repoOwner: '',
    repoName: '',
    repoBranch: 'main',
    repoPath: 'BookmarkHub.json',
    giteeToken: '',
    // GitLab repository file
    gitlabURL: 'https://gitlab.com',
    gitlabToken: '',
    gitlabProject: '',
    gitlabBranch: 'main',
    gitlabPath: 'BookmarkHub.json',
    // WebDAV (e.g. Synology NAS, Nextcloud)
    webdavURL: '',
    webdavUsername: '',
    webdavPassword: '',
    // S3-compatible storage (AWS S3, Cloudflare R2, MinIO, ...)
    s3Endpoint: '',
    s3Region: 'auto',
    s3Bucket: '',
    s3Key: 'BookmarkHub.json',
    s3AccessKey: '',
    s3SecretKey: '',
    // Sync behaviour
    enableNotify: true,
    autoSync: false,
    autoSyncInterval: 30, // minutes
    syncOnChange: true,
    deleteThreshold: 30, // percent; 0 disables delete protection
    // End-to-end encryption
    encryptEnabled: false,
    encryptPassword: '',
};

export default new OptionsSync({
    defaults: optionDefaults,

    migrations: [
        OptionsSync.migrations.removeUnused
    ],
    logging: false
});
