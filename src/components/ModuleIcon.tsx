import React from 'react';
import {
  Activity,
  Award,
  BookOpen,
  CalendarClock,
  Compass,
  Crosshair,
  Flame,
  FlaskConical,
  Globe,
  Grid,
  Layers,
  LayoutDashboard,
  Lightbulb,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Thermometer,
  Wallet,
} from 'lucide-react';
import type { ModuleDefinition } from '../config/uiCustomization';

export const ModuleIcon: React.FC<{ iconKey: ModuleDefinition['iconKey']; size?: number }> = ({ iconKey, size = 16 }) => {
  switch (iconKey) {
    case 'dashboard':
      return <LayoutDashboard size={size} />;
    case 'market_temp':
      return <Thermometer size={size} />;
    case 'etf_flow':
      return <Layers size={size} />;
    case 'watchlist':
      return <Globe size={size} />;
    case 'technical':
      return <Crosshair size={size} />;
    case 'trades':
      return <Wallet size={size} />;
    case 'backtest':
      return <FlaskConical size={size} />;
    case 'intel':
      return <Radio size={size} />;
    case 'methodology':
      return <BookOpen size={size} />;
    case 'cognition':
      return <Lightbulb size={size} />;
    case 'ledger':
      return <CalendarClock size={size} />;
    case 'maintenance':
      return <ShieldCheck size={size} />;
    case 'st_watch':
      return <Flame size={size} />;
    case 'st_ladder':
      return <Activity size={size} />;
    case 'st_clouds':
      return <Grid size={size} />;
    case 'st_anomaly':
      return <ShieldAlert size={size} />;
    case 'st_themes':
      return <Compass size={size} />;
    case 'st_lhb':
      return <Award size={size} />;
    default:
      return <LayoutDashboard size={size} />;
  }
};
