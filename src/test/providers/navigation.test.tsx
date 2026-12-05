import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { useContext, useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NavigationContext, NavigationProvider, Pages } from '../../providers/navigation'
import { OptionsContext, OptionsProvider } from '../../providers/options'
import { SettingsOptions } from '../../lib/types'

function DuplicateWalletNavigateProbe() {
  const { isInitialLoad, navigate, screen: currentScreen } = useContext(NavigationContext)

  useEffect(() => {
    navigate(Pages.Wallet)
    navigate(Pages.Wallet)
  }, [navigate])

  return <div data-testid='navigation-probe' data-screen={currentScreen} data-initial-load={String(isInitialLoad)} />
}

describe('NavigationProvider', () => {
  it('preserves the wallet initial-load flag when duplicate wallet navigations happen before render', async () => {
    render(
      <NavigationProvider>
        <DuplicateWalletNavigateProbe />
      </NavigationProvider>,
    )

    const probe = screen.getByTestId('navigation-probe')

    await waitFor(() => expect(probe).toHaveAttribute('data-screen', String(Pages.Wallet)))

    expect(probe).toHaveAttribute('data-initial-load', 'true')
  })
})

describe('NavigationProvider back from Settings', () => {
  let nav: { navigate: (page: Pages) => void; screen: Pages } = { navigate: () => {}, screen: Pages.Init }
  let setOption: (o: SettingsOptions) => void = () => {}

  function Probe() {
    const navigation = useContext(NavigationContext)
    const options = useContext(OptionsContext)
    nav = navigation
    setOption = options.setOption
    return <div data-testid='probe' data-screen={navigation.screen} data-option={options.option} />
  }

  const renderProviders = () =>
    render(
      <NavigationProvider>
        <OptionsProvider>
          <Probe />
        </OptionsProvider>
      </NavigationProvider>,
    )

  const openFromHome = (option: SettingsOptions) =>
    act(() => {
      nav.navigate(Pages.Wallet)
      nav.navigate(Pages.Settings)
      setOption(option)
    })

  const popState = () => act(() => window.dispatchEvent(new PopStateEvent('popstate')))

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('goes home from Contacts, dropping the Settings history entry left', () => {
    const go = vi.spyOn(history, 'go').mockImplementation(() => {})
    renderProviders()
    openFromHome(SettingsOptions.Contacts)

    popState()
    const probe = screen.getByTestId('probe')
    expect(probe).toHaveAttribute('data-screen', String(Pages.Wallet))
    expect(probe).toHaveAttribute('data-option', SettingsOptions.Menu)
    expect(go).toHaveBeenCalledWith(-1)
  })

  it('still returns to the Settings menu from other options', () => {
    renderProviders()
    openFromHome(SettingsOptions.Lock)

    popState()
    const probe = screen.getByTestId('probe')
    expect(probe).toHaveAttribute('data-screen', String(Pages.Settings))
    expect(probe).toHaveAttribute('data-option', SettingsOptions.Menu)
  })
})
