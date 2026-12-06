import { Redirect } from 'expo-router';

export default function PaymentAdminRedirect() {
  return <Redirect href={'/admin' as import('expo-router').Href} />;
}
