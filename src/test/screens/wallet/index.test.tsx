import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import Wallet from '../../../screens/Wallet/Index'
import { NavigationContext, Pages } from '../../../providers/navigation'
import {
  mockAspContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { OptionsContext } from '../../../providers/options'
import { SettingsOptions } from '../../../lib/types'
import { AssetsContext } from '../../../providers/assets'
import { AspContext } from '../../../providers/asp'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'

describe('Wallet screen', () => {
  it('renders the wallet screen with the correct elements', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()
    const setOption = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <OptionsContext.Provider value={{ setOption } as any}>
          <Wallet />
        </OptionsContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.getAllByText('$0.00').length).toBeGreaterThan(0)
    expect(screen.getByText('Send')).toBeInTheDocument()
    expect(screen.getByText('Receive')).toBeInTheDocument()
    expect(screen.queryByTestId('home-action-swap')).not.toBeInTheDocument()
    expect(screen.getByTestId('home-action-contacts')).toBeEnabled()
    await user.click(screen.getByTestId('home-action-contacts'))
    expect(setOption).toHaveBeenCalledWith(SettingsOptions.Contacts)
    expect(navigate).toHaveBeenCalledWith(Pages.Settings)
    expect(screen.getByText('Accounts')).toBeInTheDocument()
    expect(screen.getByText('Bitcoin')).toBeInTheDocument()
    expect(screen.getByText('Recent activity')).toBeInTheDocument()
    expect(screen.getByText('Do more with your money')).toBeInTheDocument()
    expect(screen.queryByText('Borrow against your bitcoin')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('top-right-activity'))
    expect(navigate).toHaveBeenCalledWith(Pages.Activity)

    await user.click(screen.getByTestId('top-right-settings'))
    expect(navigate).toHaveBeenCalledWith(Pages.Settings)
  })

  it('shows the verified Mutinynet USDT asset as the USD account', () => {
    render(
      <AspContext.Provider
        value={
          {
            ...mockAspContextValue,
            aspInfo: { ...mockAspContextValue.aspInfo, network: 'mutinynet' },
          } as any
        }
      >
        <AssetsContext.Provider value={{ isRegistered: (assetId) => assetId === MUTINYNET_USDT_ASSET_ID }}>
          <ConfigContext.Provider value={mockConfigContextValue as any}>
            <WalletContext.Provider
              value={
                {
                  ...mockWalletContextValue,
                  isVerifiedAsset: (assetId: string) => assetId === MUTINYNET_USDT_ASSET_ID,
                  assetBalances: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_000) }],
                  assetMetadataCache: new Map([
                    [MUTINYNET_USDT_ASSET_ID, { metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' } }],
                  ]),
                } as any
              }
            >
              <Wallet />
            </WalletContext.Provider>
          </ConfigContext.Provider>
        </AssetsContext.Provider>
      </AspContext.Provider>,
    )

    expect(screen.getByText('USD')).toBeInTheDocument()
    expect(screen.getByText('10.00 USD')).toBeInTheDocument()
    expect(screen.queryByText('USDT')).not.toBeInTheDocument()
  })

  it('keeps unverified assets off the home screen entirely', () => {
    const navigate = vi.fn()
    const assetId = 'custom-asset'

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <ConfigContext.Provider
          value={{
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, importedAssets: [assetId] },
          }}
        >
          <WalletContext.Provider
            value={
              {
                ...mockWalletContextValue,
                assetBalances: [{ assetId, amount: BigInt(1_000) }],
                assetMetadataCache: new Map([
                  [assetId, { metadata: { decimals: 2, name: 'Custom asset', ticker: 'TKN' } }],
                ]),
              } as any
            }
          >
            <Wallet />
          </WalletContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.queryByTestId(/^asset-row-TKN-/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('asset-row-other-assets')).not.toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalledWith(Pages.AppAssetDetail)
  })
})
