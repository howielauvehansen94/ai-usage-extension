import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {UsageController} from './lib/controller.js';
import {UsageIndicator} from './lib/indicator.js';

export default class AiUsageExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        const refreshIntervalSeconds = () =>
            this._settings.get_int('refresh-interval-minutes') * 60;
        this._controller = new UsageController({
            onChanged: () => this._indicator?.update(),
            getRefreshIntervalSeconds: refreshIntervalSeconds,
        });
        this._settingsChangedId = this._settings.connect(
            'changed::refresh-interval-minutes',
            () => this._controller?.reschedule(),
        );
        this._indicator = new UsageIndicator(this._controller, {
            onOpenSettings: () => this.openPreferences(),
            iconDir: this.dir.get_child('assets').get_child('providers').get_path(),
        });
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        void this._controller.start();
    }

    disable() {
        if (this._settingsChangedId)
            this._settings.disconnect(this._settingsChangedId);
        this._settingsChangedId = 0;
        this._settings = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._controller?.destroy();
        this._controller = null;
    }
}
