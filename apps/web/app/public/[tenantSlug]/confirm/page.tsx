import { LinkAction, type LinkPageProps } from "../LinkAction";

export const dynamic = "force-dynamic";

export default function Page(props: LinkPageProps) {
  return <LinkAction {...props} action="confirm" />;
}
