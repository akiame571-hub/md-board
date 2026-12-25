import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Route, Routes } from 'react-router-dom'
import 'katex/dist/katex.min.css'
import './index.css'
import { ThemeProvider } from './components/Theme'
import { ToastProvider } from './components/Toast'
import EditorPage from './pages/EditorPage'
import RoomPage from './pages/RoomPage'
import ViewerPage from './pages/ViewerPage'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <ThemeProvider>
        <ToastProvider>
          <Routes>
            <Route path="/" element={<EditorPage />} />
            <Route path="/s/:id" element={<ViewerPage />} />
            <Route path="/r/:id" element={<RoomPage />} />
            <Route path="*" element={<ViewerPage />} />
          </Routes>
        </ToastProvider>
      </ThemeProvider>
    </BrowserRouter>
  </StrictMode>,
)
