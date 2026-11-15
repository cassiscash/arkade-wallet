import { useContext, useMemo } from 'react'
import Header from './Header'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import FlexCol from '../../components/FlexCol'
import Text from '../../components/Text'
import { FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import { localizedAgo, prettyLongText } from '../../lib/format'
import { hapticLight } from '../../lib/haptics'
import { flows } from '../../lib/cassis/store'
import { formatCopUri } from '../../lib/cassis/cop/uri'

/** Cassis Order Protocol flows this wallet opened, to reopen with the same `(claim, id)`. */
export default function Orders() {
  const { setOrderInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()
  const recorded = useMemo(() => flows.list().sort((a, b) => b.lastOpenedAt - a.lastOpenedAt), [])

  const reopen = (flow: (typeof recorded)[number]) => {
    hapticLight()
    setOrderInfo({ uri: formatCopUri(flow), flowId: flow.id })
    navigate(Pages.Order)
  }

  return (
    <>
      <Header text={t('settings.orders')} back />
      <Content>
        <Padded>
          {recorded.length === 0 ? (
            <Text color='neutral-500' small wrap>
              {t('order.noOrders')}
            </Text>
          ) : (
            <FlexCol gap='0.5rem'>
              {recorded.map((flow) => (
                <button
                  key={`${flow.endpoint}/${flow.id}`}
                  type='button'
                  onClick={() => reopen(flow)}
                  className='flex w-full flex-col items-start gap-1 rounded-xl border border-neutral-200 p-3 text-left'
                >
                  <Text bold>{flow.name ?? prettyLongText(flow.endpoint, 8)}</Text>
                  <Text color='neutral-500' tiny wrap>
                    {[
                      localizedAgo(flow.lastOpenedAt, t),
                      flow.paid.length ? t('order.paidCount', { count: flow.paid.length }) : '',
                      flow.issued.length ? t('order.issuedCount', { count: flow.issued.length }) : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </button>
              ))}
            </FlexCol>
          )}
        </Padded>
      </Content>
    </>
  )
}
