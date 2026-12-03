import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { OPS_ROLES } from '../navigation';
import { hasRole } from '../utils/roles';
import { uploadHref } from '../utils/uploadLinks';

/** Whether the signed-in user may open Uploads, so pages can word upload hints for everyone else. */
export function useCanOpenUploads() {
  const { user } = useAuth();
  // /upload is operator/admin only (App.jsx), so anyone else would bounce to the Dashboard.
  return hasRole(user?.role, OPS_ROLES);
}

/** Link to the Uploads page; renders nothing when there is nowhere to go. */
export default function UploadLink({ marketplace, account, dataset, children, ...linkProps }) {
  const canOpenUploads = useCanOpenUploads();
  const href = uploadHref(marketplace, account, dataset);
  if (!href || !canOpenUploads) return null;
  return <Link to={href} {...linkProps}>{children}</Link>;
}
