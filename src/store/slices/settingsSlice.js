/**
 * Zustand Slice: 全局应用配置与双轴音源设置 (Settings Slice)
 */

import * as PlayerEngine from '../../core/player-engine';
import { loadSettings, saveSettings } from '../../core/storage';
import { loadRegistry } from '../../core/providers/lx-provider';

export const createSettingsSlice = (set, get) => ({
  currentSource: 'netease',
  searchSource: 'netease',   // 左轴：搜索来源
  playSource: 'official',    // 右轴：播放音源
  customSources: [],         // 全局共享的自定义音源注册表（设置页与搜索页实时同步）
  themeMode: 'auto',         // 'light' | 'dark' | 'auto'
  musicQuality: 'standard',  // 'low' | 'standard' | 'high' | 'lossless'
  allowMixWithOthers: false,
  enableCrossPlatformFailover: true,

  refreshCustomSources: async () => {
    try {
      const entries = await loadRegistry();
      set({ customSources: entries });

      // 若当前选中的播放音源已被删除或禁用，自动回退到官方API
      const curPlaySource = get().playSource;
      if (curPlaySource && curPlaySource.startsWith('lx:')) {
        const activeId = curPlaySource.slice(3);
        const stillEnabled = entries.some(e => e && e.id === activeId && e.enabled !== false);
        if (!stillEnabled) {
          await get().setPlaySource('official');
        }
      }

      try {
        const settings = await loadSettings();
        settings.customSources = entries;
        await saveSettings(settings);
      } catch {}

      return entries;
    } catch (e) {
      console.error('[SettingsSlice] refreshCustomSources error:', e);
      return get().customSources || [];
    }
  },

  setCurrentSource: async (source) => {
    set({ currentSource: source });
    PlayerEngine.setCurrentSource(source);
    try {
      const settings = await loadSettings();
      settings.currentSource = source;
      if (source.startsWith('lx:')) {
        settings.playSource = source;
      } else {
        settings.searchSource = source;
        settings.playSource = 'official';
      }
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist currentSource:', e);
    }
  },

  setSearchSource: async (source) => {
    set({ searchSource: source, currentSource: source });
    PlayerEngine.setCurrentSource(source);
    try {
      const settings = await loadSettings();
      settings.searchSource = source;
      settings.currentSource = source;
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist searchSource:', e);
    }
  },

  setPlaySource: async (source) => {
    set({ playSource: source, currentSource: source });
    PlayerEngine.setCurrentSource(source);
    try {
      const settings = await loadSettings();
      settings.playSource = source;
      settings.currentSource = source;
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist playSource:', e);
    }
  },

  setThemeMode: async (mode) => {
    set({ themeMode: mode });
    try {
      const settings = await loadSettings();
      settings.themeMode = mode;
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist themeMode:', e);
    }
  },

  setMusicQuality: async (quality) => {
    set({ musicQuality: quality });
    try {
      const settings = await loadSettings();
      settings.musicQuality = quality;
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist musicQuality:', e);
    }
  },

  setAllowMixWithOthers: async (value) => {
    set({ allowMixWithOthers: value });
    PlayerEngine.setAllowMixWithOthers(value);
    try {
      const settings = await loadSettings();
      settings.allowMixWithOthers = value;
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist allowMixWithOthers:', e);
    }
  },

  setEnableCrossPlatformFailover: async (value) => {
    set({ enableCrossPlatformFailover: value });
    try {
      const settings = await loadSettings();
      settings.enableCrossPlatformFailover = value;
      await saveSettings(settings);
    } catch (e) {
      console.error('[SettingsSlice] Failed to persist enableCrossPlatformFailover:', e);
    }
  },
});
