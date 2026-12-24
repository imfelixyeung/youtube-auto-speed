import { version } from "../package.json";

const manifest = {
    $schema: "https://www.schemastore.org/chrome-manifest.json",
    name: "Dynamic Speed for YouTube",
    description: "Automatically speeds up YouTube when nobody is speaking",
    version,
    manifest_version: 3,
    action: {
        default_popup: "dist/popup.html",
        default_title: "Dynamic Speed for YouTube",
        default_icon: {
            "16": "assets/auto-speed-x16.png",
            "24": "assets/auto-speed-x24.png",
            "32": "assets/auto-speed-x32.png",
            "128": "assets/auto-speed-x128.png",
            "600": "assets/auto-speed.png",
        },
    },
    content_scripts: [
        {
            matches: ["https://www.youtube.com/*"],
            js: ["dist/interceptor.js"],
            run_at: "document_start",
            world: "MAIN",
        },
        {
            matches: ["https://www.youtube.com/*"],
            js: ["dist/content.js"],
            css: ["dist/content.css"],
            run_at: "document_idle",
        },
    ],
    background: {
        service_worker: "dist/background.js",
        type: "module",
    },
    permissions: ["storage"],
};

await Bun.file("manifest.json").write(JSON.stringify(manifest, null, 4));
