import { ReactNode, useContext } from 'react'
import ReceiveIcon from '../../icons/Receive'
import ScanIcon from '../../icons/Scan'
import SendIcon from '../../icons/Send'
import UsersRoundIcon from '../../icons/UsersRound'
import { emptyRecvInfo, emptySendInfo, FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OptionsContext } from '../../providers/options'
import { SettingsOptions } from '../../lib/types'
import { WalletContext } from '../../providers/wallet'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'

interface HomeAction {
  icon: ReactNode
  label: string
  onClick?: () => void
  testId: string
  disabled?: boolean
}

export default function HomeQuickActions() {
  const { navigate } = useContext(NavigationContext)
  const { booting, dataReady } = useContext(WalletContext)
  const homeBusy = Boolean(booting) && !dataReady
  const { setRecvInfo, setSendInfo } = useContext(FlowContext)
  const { setOption } = useContext(OptionsContext)
  const { t } = useTranslation()

  const actions: HomeAction[] = [
    {
      icon: <ReceiveIcon />,
      label: t('wallet.receive'),
      onClick: () => {
        setRecvInfo(emptyRecvInfo)
        navigate(Pages.ReceiveQRCode)
      },
      testId: 'home-action-receive',
      disabled: homeBusy,
    },
    {
      icon: <SendIcon />,
      label: t('wallet.send'),
      onClick: () => {
        setSendInfo(emptySendInfo)
        navigate(Pages.SendForm)
      },
      testId: 'home-action-send',
      disabled: homeBusy,
    },
    {
      icon: <UsersRoundIcon />,
      label: t('contacts.title'),
      onClick: () => {
        setOption(SettingsOptions.Contacts)
        navigate(Pages.Settings)
      },
      testId: 'home-action-contacts',
      disabled: homeBusy,
    },
    {
      icon: <ScanIcon />,
      label: t('wallet.scan'),
      onClick: () => {
        navigate(Pages.WalletScan)
      },
      testId: 'home-action-scan',
      disabled: homeBusy,
    },
  ]

  const actionButtonProps = (action: HomeAction) => ({
    type: 'button' as const,
    className: `home-quick-action${action.disabled ? ' home-quick-action--disabled' : ''}`,
    'data-testid': action.testId,
    disabled: action.disabled,
    'aria-disabled': action.disabled,
    onClick: () => {
      if (action.disabled) return
      hapticLight()
      action.onClick?.()
    },
  })

  return (
    <div className='home-quick-actions' role='toolbar' aria-label={t('wallet.walletActions')}>
      {actions.map((action) => (
        <button key={action.label} {...actionButtonProps(action)}>
          <span className='home-quick-action__icon'>{action.icon}</span>
          <span className='home-quick-action__label'>{action.label}</span>
        </button>
      ))}
    </div>
  )
}
