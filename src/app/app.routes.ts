import { Routes } from '@angular/router';
import { DashboardComponent } from './dashboard/dashboard';
import { SettingsPlaceholderComponent } from './settings-placeholder/settings-placeholder';

export const routes: Routes = [
  { path: '', pathMatch: 'full', component: DashboardComponent },
  // Part 4 replaces SettingsPlaceholderComponent with the real form;
  // the route path/structure stays stable.
  { path: 'settings', component: SettingsPlaceholderComponent },
  { path: '**', redirectTo: '' },
];
