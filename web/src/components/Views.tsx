// Full-page views reached from the sidebar (History, Search, Scheduled tasks) and the schedule editor.
// Each view fills its container, has its own header row and scrolls on its own.
import '../i18n/views.ts';
import '../styles/views.css';

export { HistoryView } from './views/History.tsx';
export { SearchView } from './views/Search.tsx';
export { PlansView } from './views/Plans.tsx';
export { ScheduleModal } from './views/ScheduleModal.tsx';
