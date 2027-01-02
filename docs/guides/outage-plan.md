# Outage plan

**Roles.** The waiter serves. The manager runs the night and answers payment questions. The **night contact** is the venue's person who receives alerts. **Restro's contact** is the person at Restro to call.
**Before opening:** the manager and the night contact open "Tonight", turn on alerts on their devices, and know how to reach Restro's contact.
**Always:** take orders and money the usual way. Never enter an order that is already on the bill. Never take money twice.

## The POS stops

- **Staff see:** "Restro paused ordering because it can't reach [POS]", or a banner naming what to fix. Alert: "Ordering at [venue] is paused".
- **Guests see:** the menu, and "Ordering is paused right now, please order from a waiter." An order already on its way may show "Not confirmed: show [number] to your waiter".
- **Waiter:** takes orders as the venue does without its POS. Writes down what they serve and enters it later.
- **Manager:** does what the banner asks. Restro lifts its own pause. If it keeps coming back, tap "Pause ordering" while ordering is on.

## Stripe (card payments) stops

- **Staff see:** "Card payments in the app are paused: the payment provider isn't answering." The same comes as an alert. Ordering goes on.
- **Guests see:** "Card payments are paused right now. Ask your waiter." Paid song requests stop too.
- **Waiter:** takes payment in the POS. Asks first whether the guest has already paid on the phone.
- **Manager:** presses nothing; it comes back by itself. Never "Disconnect". Answers any payment question in "Needs you".

## Restro stops

- **Staff see:** "No connection. This is how things stood at [time]", or the screen does not load. **No alert arrives.**
- **Guests see:** "Weak connection. Nothing new was sent yet, we keep trying.", or "We can't reach Restro right now…". The menu may still open.
- **Waiter:** works from the POS alone. If a guest says they paid on the phone, notes the payment number and calls the manager.
- **Manager:** asks the night contact to call Restro's contact.

## The club's internet stops

- **Staff see:** on the club Wi-Fi, "No connection…". On mobile data, usually the POS banner and alert, because Restro cannot reach the POS.
- **Guests see:** as above; on the club Wi-Fi the page may not open.
- **Waiter:** as for the POS. If the POS still works, uses it.
- **Manager:** switches to mobile data, restarts the router once, then calls the night contact.

## Afterwards (manager)

1. Clear every item in "Needs you". Check the bill in the POS before each answer.
2. In "Orders", check every "Check the bill" and "Not sent" order against the bill. Enter what was served and is missing.
3. Enter the written-down orders, once.
4. For each payment number noted, and each payment without a receipt: compare the POS bill with the Stripe account. Paid twice: refund once, in one place.
5. Before closing, look at "End of night".

---

# За персонала: ако нещо спре

Приемайте поръчки и пари както обикновено. Не въвеждайте поръчка, която вече е в сметката. Не взимайте пари два пъти.

| Какво спря | Какво виждате | Какво правите |
| --- | --- | --- |
| **Касата** | „Restro спря поръчките, защото няма връзка с [касата]“ или надпис какво да се оправи | Приемате поръчки както без каса. Записвате какво сте сервирали. Управителят изпълнява написаното в надписа. |
| **Плащането с карта (Stripe)** | „Плащането с карта в приложението е спряно: доставчикът на плащания не отговаря.“ Поръчките продължават. | Приемате плащане в касата. Първо питате дали гостите вече не са платили от телефона. |
| **Restro** | „Няма връзка. Така стояха нещата в [час]“ или екранът не се зарежда. **Сигнал не идва.** | Работите само с касата. Ако гост казва, че е платил от телефона, записвате номера на плащането и викате управителя. Управителят вика нощния контакт. |
| **Интернетът** | По Wi-Fi: „Няма връзка…“. По мобилни данни обикновено: „…няма връзка с [касата]“ | Както при спряла каса. Управителят минава на мобилни данни, рестартира рутера веднъж и вика нощния контакт. |

**След това управителят:** изчиства „Чака вас“, проверява поръчките „Проверете сметката“ и „Неизпратена“, въвежда записаните поръчки само веднъж, сверява плащанията и преглежда „Край на вечерта“.
