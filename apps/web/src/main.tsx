import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initializeLocalAccess } from './features/room/local-access';
import './styles.css';

const root = createRoot(document.getElementById('root')!);
void initializeLocalAccess().then((localAccess) => root.render(<App localAccess={localAccess}/>));
