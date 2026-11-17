import { render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigContext, ConfigProvider } from '../../providers/config'

function Harness() {
  const { config, configLoaded } = useContext(ConfigContext)
  return <span data-testid='aspUrl'>{configLoaded ? config.aspUrl : 'loading'}</span>
}

const renderConfig = () =>
  render(
    <ConfigProvider>
      <Harness />
    </ConfigProvider>,
  )

describe('ConfigProvider', () => {
  beforeEach(() => localStorage.clear())

  afterEach(() => {
    vi.unstubAllEnvs()
    localStorage.clear()
  })

  it('keeps the server stored by a previous session when no dev override is set', async () => {
    localStorage.setItem('config', JSON.stringify({ aspUrl: 'https://arkade.sh' }))

    renderConfig()

    expect(await screen.findByTestId('aspUrl')).toHaveTextContent('https://arkade.sh')
  })

  it('lets VITE_ARK_SERVER override a server stored by a previous session', async () => {
    vi.stubEnv('VITE_ARK_SERVER', 'https://mutinynet.arkade.sh')
    localStorage.setItem('config', JSON.stringify({ aspUrl: 'https://arkade.sh' }))

    renderConfig()

    expect(await screen.findByTestId('aspUrl')).toHaveTextContent('https://mutinynet.arkade.sh')
  })

  it('ignores an unsubstituted runtime placeholder instead of using it as a URL', async () => {
    vi.stubEnv('VITE_ARK_SERVER', '__VITE_ARK_SERVER__')
    localStorage.setItem('config', JSON.stringify({ aspUrl: 'https://arkade.sh' }))

    renderConfig()

    expect(await screen.findByTestId('aspUrl')).toHaveTextContent('https://arkade.sh')
  })
})
