import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { OPS_ROLES } from '../navigation';
import { hasRole } from '../utils/roles';
import { uploadHref } from '../utils/uploadLinks';

/** Link to the Uploads page; renders nothing when there is nowhere to go. */
export default function UploadLink({ marketplace, account, dataset, children, ...linkProps }) {
  const { user } = useAuth();
  const href = uploadHref(marketplace, account, dataset);
  // /upload is operator/admin only (App.jsx), so anyone else would bounce to the Dashboard.
  if (!href || !hasRole(user?.role, OPS_ROLES)) return null;
  return <Link to={href} {...linkProps}>{children}</Link>;
}
