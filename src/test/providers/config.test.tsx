import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { useContext } from 'react'
import { ConfigContext, ConfigProvider } from '../../providers/config'
import { readConfigFromStorage } from '../../lib/storage'

describe('ConfigProvider executor flag', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    localStorage.clear()
  })

  it('lets the build switch override a stored executor value', async () => {
    localStorage.setItem('config', JSON.stringify({ executor: true }))
    vi.stubEnv('VITE_EXECUTOR_ENABLED', 'false')

    let executor: boolean | undefined
    const Probe = () => {
      const { config, configLoaded } = useContext(ConfigContext)
      if (configLoaded) executor = config.executor
      return null
    }
    render(
      <ConfigProvider>
        <Probe />
      </ConfigProvider>,
    )

    await waitFor(() => expect(executor).toBe(false))
    expect(readConfigFromStorage()?.executor).toBe(false)
  })
})

describe('ConfigProvider dev server override', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    localStorage.clear()
  })

  const renderedAspUrl = async () => {
    let aspUrl: string | undefined
    const Probe = () => {
      const { config, configLoaded } = useContext(ConfigContext)
      if (configLoaded) aspUrl = config.aspUrl
      return null
    }
    render(
      <ConfigProvider>
        <Probe />
      </ConfigProvider>,
    )
    await waitFor(() => expect(aspUrl).toBeDefined())
    return aspUrl
  }

  it('keeps the server stored by a previous session when no dev override is set', async () => {
    vi.stubEnv('VITE_ARK_SERVER', '')
    localStorage.setItem('config', JSON.stringify({ aspUrl: 'https://arkade.computer' }))
    expect(await renderedAspUrl()).toBe('https://arkade.computer')
  })

  it('lets VITE_ARK_SERVER override a server stored by a previous session', async () => {
    vi.stubEnv('VITE_ARK_SERVER', 'https://mutinynet.arkade.sh')
    localStorage.setItem('config', JSON.stringify({ aspUrl: 'https://arkade.computer' }))
    expect(await renderedAspUrl()).toBe('https://mutinynet.arkade.sh')
  })

  it('ignores an unsubstituted runtime placeholder instead of using it as a URL', async () => {
    vi.stubEnv('VITE_ARK_SERVER', '__VITE_ARK_SERVER__')
    localStorage.setItem('config', JSON.stringify({ aspUrl: 'https://arkade.computer' }))
    expect(await renderedAspUrl()).toBe('https://arkade.computer')
  })
})
