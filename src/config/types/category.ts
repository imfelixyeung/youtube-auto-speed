import type { ConfigType } from "./_type";

export type ConfigCategoryProps = {
    displayName: string;
    description: string;
    configs: ConfigType<unknown, HTMLElement>[];
};

export class ConfigCategory {
    public displayName: string;
    public description: string;
    public configs: ConfigType<unknown, HTMLElement>[];
    constructor(props: ConfigCategoryProps) {
        this.displayName = props.displayName;
        this.description = props.description;
        this.configs = props.configs;
    }

    public render(): HTMLElement {
        const $category = document.createElement("fieldset");
        $category.classList.add("fieldset");
        const $legend = document.createElement("legend");
        $legend.innerText = this.displayName;
        $legend.classList.add("fieldset-legend");
        $category.appendChild($legend);
        const $description = document.createElement("p");
        $description.innerText = this.description;
        $description.classList.add("config-category-description");
        $category.appendChild($description);

        this.configs.forEach((config) => {
            const [html] = config.addAndAttachToElement();
            $category.appendChild(html);
        });

        return $category;
    }
}
