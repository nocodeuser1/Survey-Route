import { useState, useEffect } from 'react';
import { Image, Upload, CheckCircle, AlertTriangle, Globe, MapPin, Sparkles } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAccount } from '../contexts/AccountContext';
import { US_STATES } from '../utils/usStates';

interface AccountBrandingSettingsProps {
  accountId: string;
}

export default function AccountBrandingSettings({ accountId }: AccountBrandingSettingsProps) {
  const { refreshAccounts } = useAccount();
  const [companyName, setCompanyName] = useState('');
  const [logoUrl, setLogoUrl] = useState('');
  const [timezone, setTimezone] = useState('');
  const [defaultStateCode, setDefaultStateCode] = useState('');
  const [aiEnabledForAdmins, setAiEnabledForAdmins] = useState(true);
  const [aiEnabledForUsers, setAiEnabledForUsers] = useState(false);
  const [aiColumnsSupported, setAiColumnsSupported] = useState(true);
  const [logoUploading, setLogoUploading] = useState(false);
  const [brandingSaving, setBrandingSaving] = useState(false);
  const [brandingMessage, setBrandingMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    loadBranding();
  }, [accountId]);

  const loadBranding = async () => {
    try {
      const { data, error } = await supabase
        .from('accounts')
        .select('company_name, logo_url, timezone, default_state_code, ai_enabled_for_admins, ai_enabled_for_users')
        .eq('id', accountId)
        .single();

      if (error && String(error.message || '').includes('ai_enabled_for_')) {
        setAiColumnsSupported(false);
        const fallback = await supabase
          .from('accounts')
          .select('company_name, logo_url, timezone, default_state_code')
          .eq('id', accountId)
          .single();
        if (fallback.error) throw fallback.error;
        if (fallback.data) {
          setCompanyName(fallback.data.company_name || '');
          setLogoUrl(fallback.data.logo_url || '');
          setTimezone(fallback.data.timezone || '');
          setDefaultStateCode(fallback.data.default_state_code || '');
          setAiEnabledForAdmins(true);
          setAiEnabledForUsers(false);
        }
        return;
      }

      if (error) throw error;

      if (data) {
        setAiColumnsSupported(true);
        setCompanyName(data.company_name || '');
        setLogoUrl(data.logo_url || '');
        setTimezone(data.timezone || '');
        setDefaultStateCode(data.default_state_code || '');
        setAiEnabledForAdmins(data.ai_enabled_for_admins !== false);
        setAiEnabledForUsers(data.ai_enabled_for_users === true);
      }
    } catch (err) {
      console.error('Error loading branding:', err);
    }
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 2 * 1024 * 1024) {
      setBrandingMessage({ type: 'error', text: 'File size must be less than 2MB' });
      return;
    }

    setLogoUploading(true);
    setBrandingMessage(null);

    try {
      const fileExt = file.name.split('.').pop();
      const fileName = `${accountId}-logo-${Date.now()}.${fileExt}`;
      const filePath = `${accountId}/${fileName}`;

      const { error: uploadError } = await supabase.storage
        .from('account-assets')
        .upload(filePath, file, {
          cacheControl: '3600',
          upsert: true,
        });

      if (uploadError) throw uploadError;

      const { data: { publicUrl } } = supabase.storage
        .from('account-assets')
        .getPublicUrl(filePath);

      setLogoUrl(publicUrl);
      setBrandingMessage({ type: 'success', text: 'Logo uploaded successfully! Remember to save changes.' });
    } catch (err: any) {
      console.error('Error uploading logo:', err);
      setBrandingMessage({ type: 'error', text: err.message || 'Failed to upload logo' });
    } finally {
      setLogoUploading(false);
    }
  };

  const handleSaveBranding = async () => {
    setBrandingSaving(true);
    setBrandingMessage(null);

    try {
      const patch: Record<string, unknown> = {
        company_name: companyName,
        logo_url: logoUrl,
        timezone: timezone || null,
        default_state_code: defaultStateCode || null,
      };
      if (aiColumnsSupported) {
        patch.ai_enabled_for_admins = aiEnabledForAdmins;
        patch.ai_enabled_for_users = aiEnabledForUsers;
      }
      const { error } = await supabase
        .from('accounts')
        .update(patch)
        .eq('id', accountId);

      if (error) throw error;

      await refreshAccounts();
      setBrandingMessage({ type: 'success', text: 'Account settings saved successfully!' });
    } catch (err: any) {
      console.error('Error saving branding:', err);
      setBrandingMessage({ type: 'error', text: err.message || 'Failed to save account settings' });
    } finally {
      setBrandingSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 mb-4">
        <Image className="w-5 h-5 text-gray-700 dark:text-gray-200 dark:text-gray-300" />
        <h3 className="text-lg font-semibold text-gray-800 dark:text-white">Account Branding</h3>
      </div>

      <p className="text-gray-600 dark:text-gray-300">
        Customize your account branding. This logo will appear on all inspections and reports for this account.
      </p>

      <div className="space-y-6">
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
            Company Name
          </label>
          <input
            type="text"
            value={companyName}
            onChange={(e) => setCompanyName(e.target.value)}
            className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
            placeholder="Enter company name"
          />
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Used in inspection reports (e.g., &quot;Camino&quot; becomes &quot;Camino SPCC Inspection&quot;)
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
            <div className="flex items-center gap-1.5">
              <Globe className="w-4 h-4" />
              Account Timezone
            </div>
          </label>
          <select
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
          >
            <option value="">Select timezone...</option>
            <optgroup label="US Timezones">
              <option value="America/New_York">Eastern (ET) - New York</option>
              <option value="America/Chicago">Central (CT) - Chicago</option>
              <option value="America/Denver">Mountain (MT) - Denver</option>
              <option value="America/Los_Angeles">Pacific (PT) - Los Angeles</option>
              <option value="America/Anchorage">Alaska (AKT) - Anchorage</option>
              <option value="Pacific/Honolulu">Hawaii (HST) - Honolulu</option>
            </optgroup>
            <optgroup label="Other Timezones">
              <option value="America/Phoenix">Arizona (MST, no DST)</option>
              <option value="America/Indiana/Indianapolis">Indiana (Eastern, no DST)</option>
              <option value="America/Boise">Mountain - Boise</option>
              <option value="America/Adak">Hawaii-Aleutian - Adak</option>
              <option value="America/Nome">Alaska - Nome</option>
              <option value="America/Juneau">Alaska - Juneau</option>
            </optgroup>
          </select>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            All dates and times across the account will be displayed in this timezone.
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
            <div className="flex items-center gap-1.5">
              <MapPin className="w-4 h-4" />
              Default State for New Facilities
            </div>
          </label>
          <select
            value={defaultStateCode}
            onChange={(e) => setDefaultStateCode(e.target.value)}
            className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
          >
            <option value="">No default (set per facility)</option>
            {US_STATES.map((s) => (
              <option key={s.code} value={s.code}>{s.name} ({s.code})</option>
            ))}
          </select>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Auto-applied to new facilities (CSV uploads and manual adds). Always editable per facility.
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
            Company Logo
          </label>
          <div className="space-y-3">
            {logoUrl && (
              <div className="flex items-center gap-4 p-4 bg-gray-50 dark:bg-gray-700 rounded-lg border border-gray-200 dark:border-gray-600 transition-colors duration-200">
                <img
                  src={logoUrl}
                  alt="Company logo"
                  className="h-16 w-auto object-contain"
                />
                <button
                  onClick={() => setLogoUrl('')}
                  className="text-sm text-red-600 hover:text-red-700"
                >
                  Remove
                </button>
              </div>
            )}
            <div className="flex items-center gap-3">
              <label className="flex-1 flex items-center justify-center gap-2 px-4 py-3 border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-lg hover:border-blue-400 dark:hover:border-blue-500 transition-colors cursor-pointer bg-white dark:bg-gray-700">
                <Upload className="w-5 h-5 text-gray-400 dark:text-gray-500" />
                <span className="text-sm text-gray-600 dark:text-gray-300">
                  {logoUploading ? 'Uploading...' : 'Upload Logo'}
                </span>
                <input
                  type="file"
                  accept="image/*"
                  onChange={handleLogoUpload}
                  disabled={logoUploading}
                  className="hidden"
                />
              </label>
            </div>
            <p className="text-xs text-gray-500">
              Recommended: PNG or JPG, max 2MB. Logo will appear on all inspections and reports.
            </p>
          </div>
        </div>

        {/* AI Account Manager Access Toggles */}
        <div className="pt-4 border-t border-gray-200 dark:border-gray-700 space-y-3">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h4 className="text-sm font-semibold text-gray-800 dark:text-white">
              AI Account Manager Access
            </h4>
          </div>
          <p className="text-xs text-gray-600 dark:text-gray-300">
            Control which roles on this account can use the AI Account Manager. Agency owners always retain access. The AI strictly follows each user&apos;s Survey-Route permissions and always requires Preview &amp; Approve before writing changes.
          </p>

          <div className="space-y-2.5">
            <label className="flex items-center justify-between gap-4 p-3 rounded-lg border border-gray-200 dark:border-gray-600 bg-gray-50/70 dark:bg-gray-700/40 cursor-pointer">
              <div>
                <div className="text-sm font-medium text-gray-900 dark:text-white">
                  Allow Account Admins
                </div>
                <div className="text-xs text-gray-500 dark:text-gray-400">
                  Enabled by default. Account admins can query, script bulk edits, and build Excel dashboards.
                </div>
              </div>
              <input
                type="checkbox"
                checked={aiEnabledForAdmins}
                disabled={!aiColumnsSupported}
                onChange={(e) => setAiEnabledForAdmins(e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
            </label>

            <label className="flex items-center justify-between gap-4 p-3 rounded-lg border border-gray-200 dark:border-gray-600 bg-gray-50/70 dark:bg-gray-700/40 cursor-pointer">
              <div>
                <div className="text-sm font-medium text-gray-900 dark:text-white">
                  Allow Regular Users
                </div>
                <div className="text-xs text-gray-500 dark:text-gray-400">
                  Off by default. Regular users can only view and edit records their Survey-Route role already permits.
                </div>
              </div>
              <input
                type="checkbox"
                checked={aiEnabledForUsers}
                disabled={!aiColumnsSupported}
                onChange={(e) => setAiEnabledForUsers(e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
            </label>

            {!aiColumnsSupported && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Run the latest Supabase AI Account Manager migration to persist custom AI toggle changes (defaults active: Admins On, Users Off).
              </p>
            )}
          </div>
        </div>

        {brandingMessage && (
          <div className={`flex items-center gap-2 p-3 rounded-lg transition-colors duration-200 ${
            brandingMessage.type === 'success'
              ? 'bg-green-50 dark:bg-green-900 border border-green-200 dark:border-green-700 text-green-800 dark:text-green-200'
              : 'bg-red-50 dark:bg-red-900 border border-red-200 dark:border-red-700 text-red-800 dark:text-red-200'
          }`}>
            {brandingMessage.type === 'success' ? (
              <CheckCircle className="w-5 h-5 flex-shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 flex-shrink-0" />
            )}
            <p className="text-sm">{brandingMessage.text}</p>
          </div>
        )}

        <div className="flex justify-end">
          <button
            onClick={handleSaveBranding}
            disabled={brandingSaving}
            className="px-6 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {brandingSaving ? 'Saving...' : 'Save Branding'}
          </button>
        </div>
      </div>
    </div>
  );
}
