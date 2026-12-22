import { Link, Navigate, Route, Routes } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Layout } from './components/Layout'
import { pages } from './routePages'

function NotFoundPage() {
  const { t } = useTranslation()
  return <section className="wb-empty"><h1>{t('shell.notFound')}</h1><Link className="wb-secondary" to="/meetings">{t('shell.backToMeetings')}</Link></section>
}

export function App() {
  return <Routes><Route element={<Layout/>}>
    <Route index element={<Navigate to="/desk" replace/>}/>
    {pages.map(({ path, element }) => <Route key={path} path={path} element={element}/>)}
    <Route path="*" element={<NotFoundPage/>}/>
  </Route></Routes>
}
