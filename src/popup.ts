import {
    ALIGNMENT_CATEGORY,
    AUTO_SPEED_CATEGORY,
    REDACT_CATEGORY,
    VISUALS_CATEGORY,
} from "./config";

const $config = document.querySelector("#config") as HTMLDivElement;

const configCategories = [
    AUTO_SPEED_CATEGORY,
    REDACT_CATEGORY,
    VISUALS_CATEGORY,
    ALIGNMENT_CATEGORY,
];

configCategories.forEach((config) => {
    const html = config.render();
    $config.appendChild(html);
});
