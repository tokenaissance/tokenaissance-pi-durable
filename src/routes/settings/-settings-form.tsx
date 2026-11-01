import { useState } from 'react';
import { useForm } from '@tanstack/react-form';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { z } from 'zod';

import { userInfoKeys } from '@/modules/account/user-info';
import { apiDelete, apiPatch } from '@/lib/api-client';
import { m } from '@/paraglide/messages.js';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { TextField } from '@/components/form-field';
import { ImageUploader, ImageUploaderValue } from '@/components/image-uploader';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const profileSchema = z.object({
  name: z.string().min(1),
});

export function SettingsForm({
  name: initialName,
  email,
  image: initialImage,
}: {
  name: string;
  email: string;
  image: string;
}) {
  const [image, setImage] = useState(initialImage);
  const queryClient = useQueryClient();

  const saveMutation = useMutation({
    mutationFn: (values: { name: string; image: string }) =>
      apiPatch('/api/user/profile', values),
    onSuccess: () => {
      toast.success(m['settings.profile.saved']());
      // The canonical key, so the derived invite-gate view refetches the full
      // payload instead of being replaced by this form's narrow shape.
      queryClient.invalidateQueries({ queryKey: userInfoKeys.info() });
    },
    onError: (err: any) => {
      toast.error(err?.message || m['settings.profile.save_failed']());
    },
  });

  const form = useForm({
    defaultValues: { name: initialName },
    validators: { onSubmit: profileSchema },
    onSubmit: async ({ value }) => {
      await saveMutation
        .mutateAsync({ name: value.name, image })
        .catch(() => {});
    },
  });

  function handleAvatarChange(items: ImageUploaderValue[]) {
    const uploaded = items.find(
      (item) => item.status === 'uploaded' && item.url
    );
    setImage(uploaded?.url || '');
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        form.handleSubmit();
      }}
      className="space-y-6"
    >
      <div>
        <h1 className="font-serif text-3xl font-normal tracking-tight md:text-4xl">
          {m['settings.profile.title']()}
        </h1>
        <p className="text-muted-foreground">
          {m['settings.profile.description']()}
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{m['settings.profile.profile']()}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6 pb-2">
          <div className="space-y-2">
            <Label>{m['settings.profile.avatar']()}</Label>
            <ImageUploader
              defaultPreviews={image ? [image] : []}
              onChange={handleAvatarChange}
              maxSizeMB={2}
              emptyHint={m['settings.profile.avatar_hint']()}
            />
          </div>
          <div className="space-y-2">
            <form.Field name="name">
              {(field) => (
                <TextField
                  field={field}
                  label={m['settings.profile.name']()}
                  required
                />
              )}
            </form.Field>
          </div>
          <div className="space-y-2">
            <Label htmlFor="email">{m['settings.profile.email']()}</Label>
            <Input id="email" value={email} disabled className="opacity-60" />
          </div>
        </CardContent>
        <CardFooter>
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(isSubmitting) => (
              <Button
                type="submit"
                disabled={isSubmitting || saveMutation.isPending}
              >
                {isSubmitting || saveMutation.isPending
                  ? m['settings.profile.saving']()
                  : m['settings.profile.save']()}
              </Button>
            )}
          </form.Subscribe>
        </CardFooter>
      </Card>
    </form>
  );
}

/**
 * Irreversible, so it is a section of its own with a typed confirmation rather
 * than a button next to "Save". The endpoint erases the agent object first and the
 * database rows second; this only reports what happened.
 */
export function DangerZone() {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const erase = async () => {
    setPending(true);
    setError(null);
    try {
      await apiDelete('/api/account');
      // The cookie is cleared by the endpoint; a full navigation drops every cached
      // query that belongs to the account that no longer exists.
      window.location.href = '/';
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setPending(false);
      setOpen(false);
    }
  };

  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle className="text-destructive">
          {m['settings.account.danger_title']()}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p className="text-muted-foreground">
          {m['settings.account.danger_body']()}
        </p>
        {error && <p className="text-destructive">{error}</p>}
      </CardContent>
      <CardFooter>
        <Button
          variant="destructive"
          disabled={pending}
          onClick={() => setOpen(true)}
        >
          {pending
            ? m['settings.account.deleting']()
            : m['settings.account.delete_button']()}
        </Button>
      </CardFooter>

      <ConfirmDialog
        open={open}
        destructive
        title={m['settings.account.confirm_title']()}
        description={m['settings.account.confirm_body']()}
        confirmLabel={m['settings.account.confirm_action']()}
        cancelLabel={m['settings.account.cancel']()}
        onCancel={() => setOpen(false)}
        onConfirm={() => void erase()}
      />
    </Card>
  );
}
